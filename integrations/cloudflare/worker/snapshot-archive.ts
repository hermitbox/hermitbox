// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Snapshot archives of a Cloudflare Container's `/data` in the `SNAPSHOTS` R2
 * bucket: capture, restore and delete through `@cloudflare/sandbox`
 * `DirectoryBackup` when the image ships `sandbox-shim`, or a `tar` stream
 * otherwise, the archive a sleep keeps, and the marker that lets a restored
 * container's entrypoint start.
 *
 * This module holds no Durable Object state and doesn't fence generations
 * itself; its caller passes the check (`sandbox.ts`).
 */

import type { Container } from '@cloudflare/containers'
import {
  DirectoryBackup,
  type DirectoryBackupRecord,
  SandboxProtocolError,
} from '@cloudflare/sandbox'
import {
  ContainerBackendError,
  type ContainerSnapshotRecord,
} from 'hermitbox/backend'
import { SANDBOX_DATA_DIR } from '../src/agent-http.ts'
import { RESTORE_READY_MARKER, SANDBOX_SHIM_PATH } from '../src/sandbox-exec.ts'
import type {
  CloudflareWorkerEnv,
  DirectoryBackupGatewayBinding,
} from './env.ts'

export const SNAPSHOT_PREFIX = 'snapshots/'

export async function captureSnapshotArchive(
  container: NonNullable<Container['ctx']['container']>,
  env: CloudflareWorkerEnv,
  sandboxId: string,
  shimPresent: boolean,
  gatewayOverride?: DirectoryBackupGatewayBinding,
): Promise<ContainerSnapshotRecord> {
  const bucket = env.SNAPSHOTS
  if (!bucket) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'R2 SNAPSHOTS bucket binding is required for container snapshots',
      'SNAPSHOTS',
    )
  }
  const gateway = gatewayOverride ?? env.DIRECTORY_BACKUP_GATEWAY
  if (gateway && shimPresent) {
    try {
      const backup = new DirectoryBackup(container, gateway, {
        binding: 'SNAPSHOTS',
        prefix: SNAPSHOT_PREFIX,
      })
      const record = await backup.backup({ dir: SANDBOX_DATA_DIR })
      await bucket.put(
        `${SNAPSHOT_PREFIX}records/${record.id}.json`,
        JSON.stringify(record),
      )
      return {
        id: record.id,
        sizeBytes: record.size,
        at: new Date().toISOString(),
        dir: record.dir,
      }
    } catch (error) {
      if (!SandboxProtocolError.is(error)) throw error
    }
  }

  const snapId = crypto.randomUUID()
  const proc = await container.exec(
    [
      'sh',
      '-c',
      'mkdir -p "$1" && tar -czf - -C "$1" .',
      'hermitbox-snapshot-tar',
      SANDBOX_DATA_DIR,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const out = await proc.output()
  if (out.exitCode !== 0) {
    throw new ContainerBackendError(
      'backend_failed',
      `Snapshot archive failed: ${new TextDecoder().decode(out.stderr)}`,
    )
  }
  await bucket.put(`${SNAPSHOT_PREFIX}${snapId}.tar.gz`, out.stdout)
  return {
    id: snapId,
    sizeBytes: out.stdout.byteLength,
    at: new Date().toISOString(),
    dir: `${SANDBOX_DATA_DIR} (${sandboxId})`,
  }
}

async function signalContainerRestoreReady(
  container: NonNullable<Container['ctx']['container']>,
): Promise<void> {
  const proc = await container.exec(
    [
      'sh',
      '-c',
      'mkdir -p "$(dirname "$1")" && : > "$1"',
      'hermitbox-restore-ready',
      RESTORE_READY_MARKER,
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  )
  const out = await proc.output()
  if (out.exitCode !== 0) {
    throw new ContainerBackendError(
      'backend_failed',
      `Restore completion marker failed: ${new TextDecoder().decode(out.stderr)}`,
    )
  }
}

export async function restoreSnapshotArchive(
  requireContainer: () => NonNullable<Container['ctx']['container']>,
  env: CloudflareWorkerEnv,
  snapshotId: string,
  assertCurrent: () => void,
  shimPresent: () => Promise<boolean>,
  gateway?: DirectoryBackupGatewayBinding,
): Promise<void> {
  const bucket = env.SNAPSHOTS
  if (!bucket) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'R2 SNAPSHOTS bucket binding is required to restore snapshots',
      'SNAPSHOTS',
    )
  }
  const container = requireContainer()
  const metaObj = await bucket.get(
    `${SNAPSHOT_PREFIX}records/${snapshotId}.json`,
  )
  if (metaObj && gateway) {
    const record = (await metaObj.json()) as DirectoryBackupRecord
    if (!(await shimPresent())) {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Snapshot ${snapshotId} is a directory backup, which only an image with ${SANDBOX_SHIM_PATH} can restore`,
        'sandbox-shim',
        'Deploy with --dockerfile and an image that copies sandbox-shim from the Cloudflare sandbox image, as deploy/platforms/cloudflare/Dockerfile does.',
      )
    }
    assertCurrent()
    const backup = new DirectoryBackup(container, gateway, {
      binding: 'SNAPSHOTS',
      prefix: SNAPSHOT_PREFIX,
    })
    await backup.restore(record, { dir: SANDBOX_DATA_DIR })
    assertCurrent()
    await signalContainerRestoreReady(container)
    return
  }

  const tarObj = await bucket.get(`${SNAPSHOT_PREFIX}${snapshotId}.tar.gz`)
  if (!tarObj?.body) {
    throw new ContainerBackendError(
      'not_found',
      `Snapshot ${snapshotId} not found`,
      snapshotId,
    )
  }
  assertCurrent()
  const proc = await container.exec(
    [
      'sh',
      '-c',
      'mkdir -p "$1" && tar -xzf - -C "$1"',
      'hermitbox-restore-tar',
      SANDBOX_DATA_DIR,
    ],
    { stdin: tarObj.body, stdout: 'ignore', stderr: 'pipe' },
  )
  const out = await proc.output()
  if (out.exitCode !== 0) {
    throw new ContainerBackendError(
      'backend_failed',
      `Snapshot restore failed: ${new TextDecoder().decode(out.stderr)}`,
    )
  }
  assertCurrent()
  await signalContainerRestoreReady(container)
}

/**
 * Saves `/data` before a sleep stops the container, since a Cloudflare
 * Container's disk ends with it. Refuses when the Worker has no bucket.
 */
export async function captureSleepArchive(
  container: NonNullable<Container['ctx']['container']>,
  env: CloudflareWorkerEnv,
  sandboxId: string,
  shimPresent: boolean,
  gateway?: DirectoryBackupGatewayBinding,
): Promise<string> {
  if (!env.SNAPSHOTS) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Sleeping a Cloudflare Container keeps /data only in R2, and this Worker has no SNAPSHOTS bucket',
      'SNAPSHOTS',
      'Enable R2 on the Cloudflare account and deploy again (hermitbox deploy cloudflare creates <worker>-snapshots), or stop or delete the sandbox instead.',
    )
  }
  const record = await captureSnapshotArchive(
    container,
    env,
    sandboxId,
    shimPresent,
    gateway,
  )
  return record.id
}

/** Removes an archive nothing reads again; best effort. */
export async function deleteSnapshotArchive(
  container: Container['ctx']['container'] | undefined,
  env: CloudflareWorkerEnv,
  snapshotId: string | undefined,
  gateway?: DirectoryBackupGatewayBinding,
): Promise<void> {
  const bucket = env.SNAPSHOTS
  if (!snapshotId || !bucket) return
  try {
    const metaKey = `${SNAPSHOT_PREFIX}records/${snapshotId}.json`
    const metaObj = await bucket.get(metaKey)
    if (metaObj && gateway && container) {
      const record = (await metaObj.json()) as DirectoryBackupRecord
      await new DirectoryBackup(container, gateway, {
        binding: 'SNAPSHOTS',
        prefix: SNAPSHOT_PREFIX,
      }).delete(record)
      await bucket.delete(metaKey)
      return
    }
    await bucket.delete(`${SNAPSHOT_PREFIX}${snapshotId}.tar.gz`)
  } catch (error) {
    console.error('Could not remove snapshot archive', snapshotId, error)
  }
}
