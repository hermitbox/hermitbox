// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * R2 state backup helpers for `HermitboxContainer`: archives `/data` to
 * `snapshots/state/<id>.tar.gz` before stopping or sleeping a container,
 * restores that archive on the next `start` or `wake`, and clones a stopped
 * sandbox's backup into an independent `snapshots/<id>.tar.gz` snapshot.
 *
 * This module does not own container metadata SQLite rows or lifecycle
 * locking (`sandbox.ts`).
 */

import type { Container } from '@cloudflare/containers'
import {
  ContainerBackendError,
  type ContainerSnapshotRecord,
} from 'hermitbox/backend'
import { SANDBOX_DATA_DIR } from '../src/agent-http.ts'

export const STATE_BACKUP_PREFIX = 'snapshots/state/'
const SNAPSHOT_PREFIX = 'snapshots/'

type NativeContainer = NonNullable<Container['ctx']['container']>

export async function captureStateBackup(
  container: NativeContainer,
  bucket: R2Bucket,
): Promise<string> {
  const backupId = crypto.randomUUID()
  const proc = await container.exec(
    [
      'sh',
      '-c',
      'mkdir -p "$1" && tar -czf - -C "$1" .',
      'hermitbox-state-backup',
      SANDBOX_DATA_DIR,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const out = await proc.output()
  if (out.exitCode !== 0) {
    throw new ContainerBackendError(
      'backend_failed',
      `State backup failed: ${new TextDecoder().decode(out.stderr)}`,
    )
  }
  await bucket.put(`${STATE_BACKUP_PREFIX}${backupId}.tar.gz`, out.stdout)
  return backupId
}

export async function restoreStateBackup(
  container: NativeContainer,
  bucket: R2Bucket,
  backupId: string,
): Promise<void> {
  const tarObj = await bucket.get(`${STATE_BACKUP_PREFIX}${backupId}.tar.gz`)
  if (!tarObj?.body) {
    throw new ContainerBackendError(
      'not_found',
      `Saved state backup ${backupId} not found`,
      backupId,
    )
  }
  const proc = await container.exec(
    [
      'sh',
      '-c',
      'mkdir -p "$1" && tar -xzf - -C "$1"',
      'hermitbox-state-restore',
      SANDBOX_DATA_DIR,
    ],
    { stdin: tarObj.body, stdout: 'ignore', stderr: 'pipe' },
  )
  const out = await proc.output()
  if (out.exitCode !== 0) {
    throw new ContainerBackendError(
      'backend_failed',
      `State restore failed: ${new TextDecoder().decode(out.stderr)}`,
    )
  }
}

export async function cloneStateBackupToSnapshot(
  bucket: R2Bucket,
  backupId: string,
  sandboxId: string,
): Promise<ContainerSnapshotRecord> {
  const obj = await bucket.get(`${STATE_BACKUP_PREFIX}${backupId}.tar.gz`)
  if (!obj) {
    throw new ContainerBackendError(
      'not_found',
      `Saved state backup ${backupId} not found`,
      backupId,
    )
  }
  const bytes = new Uint8Array(await obj.arrayBuffer())
  const snapId = crypto.randomUUID()
  await bucket.put(`${SNAPSHOT_PREFIX}${snapId}.tar.gz`, bytes)
  return {
    id: snapId,
    sizeBytes: bytes.byteLength,
    at: new Date().toISOString(),
    dir: `${SANDBOX_DATA_DIR} (${sandboxId})`,
  }
}

export async function deleteStateBackup(
  bucket: R2Bucket,
  backupId: string,
): Promise<void> {
  await bucket
    .delete(`${STATE_BACKUP_PREFIX}${backupId}.tar.gz`)
    .catch(() => {})
}
