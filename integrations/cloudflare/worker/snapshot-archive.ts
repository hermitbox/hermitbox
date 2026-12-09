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
import {
  quiesceSupervisedWorkload,
  RESTORE_READY_MARKER,
  SANDBOX_SHIM_PATH,
} from '../src/sandbox-exec.ts'
import type {
  CloudflareWorkerEnv,
  DirectoryBackupGatewayBinding,
} from './env.ts'

export const SNAPSHOT_PREFIX = 'snapshots/'

/**
 * Routes the container's backup host to `DirectoryBackupGateway`, refusing
 * it until a backup or restore grants it. Called once the container starts
 * and before an egress allowlist or denylist installs its catch-all, which
 * would otherwise take that host too and refuse every part of a backup.
 */
export async function interceptBackups(
  container: NonNullable<Container['ctx']['container']>,
  env: CloudflareWorkerEnv,
  gateway: DirectoryBackupGatewayBinding | undefined,
): Promise<void> {
  if (!env.SNAPSHOTS || !gateway) return
  await new DirectoryBackup(container, gateway, {
    binding: 'SNAPSHOTS',
    prefix: SNAPSHOT_PREFIX,
  }).intercept()
}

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
 * Refuses a sleep that couldn't keep `/data`: a Cloudflare Container's disk
 * ends with it, so `/data` is kept in R2, and restored before an explicit
 * entrypoint starts. An image's own command can't be held back that way.
 */
export function assertSleepKeepsData(
  env: CloudflareWorkerEnv,
  entrypoint: readonly string[] | undefined,
): void {
  if (!env.SNAPSHOTS) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Sleeping a Cloudflare Container keeps /data only in R2, and this Worker has no SNAPSHOTS bucket',
      'SNAPSHOTS',
      'Enable R2 on the Cloudflare account and deploy again (hermitbox deploy cloudflare creates <worker>-snapshots), or stop or delete the sandbox instead.',
    )
  }
  if (!entrypoint?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Sleeping a Cloudflare Container restores /data before the entrypoint starts, and this sandbox runs its image command instead of an explicit entrypoint',
      'entrypoint',
      'Create the sandbox with an explicit entrypoint (the Hermitbox SDK supplies one), or stop or delete it instead.',
    )
  }
}

/**
 * Saves `/data` for a sleep and answers the archive's id: stops the workload
 * under the boot shell first (`stop` signals PID 1, killing it after
 * `graceMs`), so the archive holds what it wrote on its way out. `held` is
 * told once the container is held with its workload stopped. When the archive
 * fails, the container stays held with `/data` on its disk, and the error says
 * so: nothing here ends it.
 */
export async function saveSleepArchive(
  container: NonNullable<Container['ctx']['container']>,
  env: CloudflareWorkerEnv,
  sandboxId: string,
  sleep: {
    entrypoint: readonly string[] | undefined
    stop: () => Promise<void>
    graceMs: number
    shimPresent: () => Promise<boolean>
    held: () => void
    gateway?: DirectoryBackupGatewayBinding
  },
): Promise<string> {
  assertSleepKeepsData(env, sleep.entrypoint)
  const held = await quiesceSupervisedWorkload(
    container,
    sleep.stop,
    sleep.graceMs,
  )
  if (!container.running) {
    throw new ContainerBackendError(
      'backend_failed',
      'The container exited before /data was saved; the sandbox is stopped',
    )
  }
  if (held) sleep.held()
  else console.error('Saving /data of a container booted unsupervised')
  try {
    const record = await captureSnapshotArchive(
      container,
      env,
      sandboxId,
      await sleep.shimPresent(),
      sleep.gateway,
    )
    return record.id
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new ContainerBackendError(
      'backend_failed',
      held
        ? `The sandbox did not sleep: saving /data to R2 failed (${cause}). Its workload is stopped and its container is kept with /data until a sleep saves it.`
        : `The sandbox did not sleep: saving /data to R2 failed (${cause}). It is still running.`,
      'SNAPSHOTS',
      held
        ? 'Sleep it again once R2 answers, or wake it to run its workload again on the same /data.'
        : 'Sleep it again once R2 answers.',
    )
  }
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

/** Clones a stopped/sleeping sandbox's saved R2 archive into an independent snapshot. */
export async function cloneSnapshotArchive(
  bucket: R2Bucket,
  sourceId: string,
  sandboxId: string,
): Promise<ContainerSnapshotRecord> {
  const metaObj = await bucket.get(`${SNAPSHOT_PREFIX}records/${sourceId}.json`)
  if (metaObj) {
    const record = (await metaObj.json()) as DirectoryBackupRecord
    const archiveObj = await bucket.get(`${SNAPSHOT_PREFIX}${sourceId}.tar.zst`)
    if (!archiveObj?.body) {
      throw new ContainerBackendError(
        'not_found',
        `Saved snapshot archive ${sourceId} not found`,
        sourceId,
      )
    }
    const newId = crypto.randomUUID()
    await bucket.put(`${SNAPSHOT_PREFIX}${newId}.tar.zst`, archiveObj.body)
    await bucket.put(
      `${SNAPSHOT_PREFIX}records/${newId}.json`,
      JSON.stringify({ ...record, id: newId }),
    )
    return {
      id: newId,
      sizeBytes: record.size,
      at: new Date().toISOString(),
      dir: record.dir,
    }
  }

  const tarObj = await bucket.get(`${SNAPSHOT_PREFIX}${sourceId}.tar.gz`)
  if (!tarObj?.body) {
    throw new ContainerBackendError(
      'not_found',
      `Saved snapshot archive ${sourceId} not found`,
      sourceId,
    )
  }
  const newId = crypto.randomUUID()
  await bucket.put(`${SNAPSHOT_PREFIX}${newId}.tar.gz`, tarObj.body)
  return {
    id: newId,
    sizeBytes: tarObj.size,
    at: new Date().toISOString(),
    dir: `${SANDBOX_DATA_DIR} (${sandboxId})`,
  }
}
