// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Control-plane storage contracts, expiration reaping, ownership lookup, and
 * generation-guarded runtime state reconciliation for Hermitbox Cloudflare
 * Containers.
 *
 * This module owns no HTTP routing (`control-http.ts`) or Durable Object
 * SQLite bindings (`worker/control.ts`).
 */

import {
  ContainerBackendError,
  type ContainerStartSpec,
  type Guarantee,
} from 'hermitbox/backend'
import type { components } from '../../../sdk/typescript/src/generated/api.ts'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import type { CloudflareContainerBackend } from './backend.ts'

type SandboxView = components['schemas']['Sandbox']

export type StoredSandbox = {
  id: string
  project: string
  generation: number
  name?: string
  labels?: Record<string, string>
  metadata?: Record<string, unknown>
  autoDelete?: boolean
  spec: Omit<ContainerStartSpec, 'env'> & { env?: Record<string, string> }
  sealedSecrets?: string
  state: SandboxView['state']
  guarantees: Record<Guarantee, boolean>
  idle?: number
  ttl?: number
  createdAt: string
  updatedAt: string
  expiresAt: string | null
}

export type StoredSnapshot = {
  id: string
  sandbox: string
  project: string
  sizeBytes: number
  at: string
  spec: StoredSandbox['spec']
}

export type IdempotentEntry = {
  fingerprint: string
  response: SandboxView
}

export interface ControlStore {
  getSandbox(id: string): Promise<StoredSandbox | null>
  findSandboxByName(
    project: string,
    name: string,
  ): Promise<StoredSandbox | null>
  listSandboxes(project: string): Promise<StoredSandbox[]>
  listAllSandboxes?(): Promise<StoredSandbox[]>
  putSandbox(record: StoredSandbox): Promise<void>
  deleteSandbox(id: string): Promise<boolean>
  syncExpirationAlarm?(): Promise<void>
  getSnapshot(id: string): Promise<StoredSnapshot | null>
  listSnapshots(sandboxId: string): Promise<StoredSnapshot[]>
  putSnapshot(record: StoredSnapshot): Promise<void>
  deleteSnapshot(sandboxId: string, snapshotId: string): Promise<boolean>
  getIdempotent(project: string, key: string): Promise<IdempotentEntry | null>
  putIdempotent(
    project: string,
    key: string,
    entry: IdempotentEntry,
  ): Promise<void>
}

export function isExpired(record: StoredSandbox, nowMs = Date.now()): boolean {
  return record.expiresAt !== null && Date.parse(record.expiresAt) <= nowMs
}

export async function destroyExpiredRecord(
  record: StoredSandbox,
  store: ControlStore,
  backend: CloudflareContainerBackend,
  nowMs = Date.now(),
): Promise<StoredSandbox | null> {
  const current = await store.getSandbox(record.id)
  if (!current) return null
  if (!isExpired(current, nowMs)) return current
  let target = current
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await backend.destroy(target.id, target.generation)
      await store.deleteSandbox(target.id)
      return null
    } catch (error) {
      if (!(error instanceof ContainerBackendError)) throw error
      if (error.code === 'not_found') {
        await store.deleteSandbox(target.id)
        return null
      }
      if (error.code !== 'generation_fenced') throw error
      const latest = await store.getSandbox(target.id)
      if (!latest) return null
      if (!isExpired(latest, nowMs)) return latest
      const live = await backend.inspect(target.id)
      if (!live) {
        await store.deleteSandbox(target.id)
        return null
      }
      const reconciled: StoredSandbox =
        live.generation > latest.generation
          ? {
              ...latest,
              generation: live.generation,
              state: live.state,
              updatedAt: new Date(nowMs).toISOString(),
            }
          : latest
      if (reconciled !== latest) await store.putSandbox(reconciled)
      if (attempt === 1 || reconciled.generation <= target.generation) {
        return reconciled
      }
      target = reconciled
    }
  }
  return target
}

const storeSandboxLocks = new WeakMap<
  ControlStore,
  Map<string, Promise<void>>
>()

export async function withSandboxLock<T>(
  store: ControlStore,
  id: string,
  fn: () => Promise<T>,
): Promise<T> {
  let locks = storeSandboxLocks.get(store)
  if (!locks) {
    locks = new Map()
    storeSandboxLocks.set(store, locks)
  }
  const previous = locks.get(id) ?? Promise.resolve()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => gate)
  locks.set(id, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(id) === tail) {
      locks.delete(id)
    }
  }
}

export async function reapExpiredById(
  id: string,
  store: ControlStore,
  backend: CloudflareContainerBackend,
  nowMs = Date.now(),
): Promise<StoredSandbox | null> {
  return withSandboxLock(store, id, async () => {
    const current = await store.getSandbox(id)
    if (!current) return null
    if (!isExpired(current, nowMs)) return current
    return destroyExpiredRecord(current, store, backend, nowMs)
  })
}

export async function reapExpiredSandboxes(
  store: ControlStore,
  backend: CloudflareContainerBackend,
  nowMs = Date.now(),
): Promise<number | null> {
  if (!store.listAllSandboxes) return null
  const all = await store.listAllSandboxes()
  let nextExpiryMs: number | null = null
  for (const record of all) {
    if (record.expiresAt === null) continue
    const expiryMs = Date.parse(record.expiresAt)
    if (!Number.isFinite(expiryMs)) continue
    if (expiryMs <= nowMs) {
      const kept = await reapExpiredById(record.id, store, backend, nowMs)
      const keptMs = kept?.expiresAt ? Date.parse(kept.expiresAt) : Number.NaN
      if (Number.isFinite(keptMs)) {
        const retryAt = Math.max(keptMs, nowMs + SDK_DEFAULTS.secondMs)
        if (nextExpiryMs === null || retryAt < nextExpiryMs) {
          nextExpiryMs = retryAt
        }
      }
    } else if (nextExpiryMs === null || expiryMs < nextExpiryMs) {
      nextExpiryMs = expiryMs
    }
  }
  return nextExpiryMs
}

export async function requireOwnedSandbox(
  store: ControlStore,
  backend: CloudflareContainerBackend,
  id: string,
  project: string,
  locked = false,
): Promise<StoredSandbox> {
  const record = await store.getSandbox(id)
  if (!record || record.project !== project) {
    throw new ContainerBackendError('not_found', `No such sandbox ${id}`, id)
  }
  if (isExpired(record)) {
    const kept = locked
      ? await destroyExpiredRecord(record, store, backend)
      : await reapExpiredById(id, store, backend)
    await store.syncExpirationAlarm?.()
    if (!kept) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} has expired`,
        id,
      )
    }
    return kept
  }
  return record
}

export async function reconcileRuntimeState(
  record: StoredSandbox,
  store: ControlStore,
  backend: CloudflareContainerBackend,
): Promise<StoredSandbox | null> {
  const live = await backend.inspect(record.id).catch(() => null)
  const current = await store.getSandbox(record.id)
  if (!current || current.project !== record.project) return null
  if (
    !live ||
    live.generation !== current.generation ||
    live.state === current.state
  ) {
    return current
  }
  const updated: StoredSandbox = {
    ...current,
    state: live.state,
    updatedAt: new Date().toISOString(),
  }
  await store.putSandbox(updated)
  return updated
}
