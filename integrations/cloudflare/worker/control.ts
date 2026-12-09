// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Control-plane Durable Object backed by SQLite storage for Hermitbox on
 * Cloudflare Workers. Implements `ControlStore` and `CloudflareContainerHost`
 * over `HermitboxContainer` stubs and handles `/healthz` plus `/v1/*` HTTP routes.
 *
 * This module does not proxy external end-user port traffic directly
 * (`index.ts`, `sandbox.ts`).
 */

import { DurableObject } from 'cloudflare:workers'
import {
  DirectoryBackup,
  type DirectoryBackupRecord,
} from '@cloudflare/sandbox'
import type { ContainerEndpoint } from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import {
  CloudflareContainerBackend,
  type CloudflareContainerHost,
  withBackendErrors,
} from '../src/backend.ts'
import { CLOUDFLARE_MANAGED_IMAGE } from '../src/capabilities.ts'
import {
  type ControlStore,
  handleControlRequest,
  type IdempotentEntry,
  reapExpiredSandboxes,
  type StoredSandbox,
  type StoredSnapshot,
} from '../src/control-http.ts'
import {
  type CloudflareWorkerEnv,
  type DirectoryBackupGatewayBinding,
  tokenSecretFor,
} from './env.ts'
import type { HermitboxContainer } from './sandbox.ts'

const SNAPSHOT_PREFIX = 'snapshots/'

export class HermitboxControl extends DurableObject<
  CloudflareWorkerEnv<undefined, HermitboxContainer>
> {
  private schemaReady = false
  private controlStore: ControlStore | null = null

  private ensureSchema() {
    if (this.schemaReady) return
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS sandboxes (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        name TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS sandboxes_project_name_uniq
        ON sandboxes (project, name) WHERE name IS NOT NULL;
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        sandbox TEXT NOT NULL,
        project TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        op_key TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        response TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
    this.schemaReady = true
  }

  private store(): ControlStore {
    if (this.controlStore) return this.controlStore
    this.ensureSchema()
    const sql = this.ctx.storage.sql
    this.controlStore = {
      getSandbox: async (id) => {
        const row = sql
          .exec<{ data: string }>('SELECT data FROM sandboxes WHERE id = ?', id)
          .toArray()[0]
        return row ? (JSON.parse(row.data) as StoredSandbox) : null
      },
      findSandboxByName: async (project, name) => {
        const row = sql
          .exec<{ data: string }>(
            'SELECT data FROM sandboxes WHERE project = ? AND name = ?',
            project,
            name,
          )
          .toArray()[0]
        return row ? (JSON.parse(row.data) as StoredSandbox) : null
      },
      listSandboxes: async (project) =>
        sql
          .exec<{ data: string }>(
            'SELECT data FROM sandboxes WHERE project = ? ORDER BY updated_at DESC',
            project,
          )
          .toArray()
          .map((row) => JSON.parse(row.data) as StoredSandbox),
      listAllSandboxes: async () =>
        sql
          .exec<{ data: string }>('SELECT data FROM sandboxes')
          .toArray()
          .map((row) => JSON.parse(row.data) as StoredSandbox),
      putSandbox: async (record) => {
        sql.exec(
          'INSERT OR REPLACE INTO sandboxes (id, project, name, updated_at, data) VALUES (?, ?, ?, ?, ?)',
          record.id,
          record.project,
          record.name ?? null,
          record.updatedAt,
          JSON.stringify(record),
        )
      },
      deleteSandbox: async (id) => {
        const existing = sql
          .exec<{ id: string }>('SELECT id FROM sandboxes WHERE id = ?', id)
          .toArray()
        sql.exec('DELETE FROM sandboxes WHERE id = ?', id)
        return existing.length > 0
      },
      syncExpirationAlarm: async () => {
        const rows = sql
          .exec<{ data: string }>('SELECT data FROM sandboxes')
          .toArray()
        let nextExpiryMs: number | null = null
        for (const row of rows) {
          const rec = JSON.parse(row.data) as StoredSandbox
          if (rec.expiresAt === null) continue
          const expiryMs = Date.parse(rec.expiresAt)
          if (!Number.isFinite(expiryMs)) continue
          if (nextExpiryMs === null || expiryMs < nextExpiryMs) {
            nextExpiryMs = expiryMs
          }
        }
        if (nextExpiryMs !== null) {
          await this.ctx.storage.setAlarm(Math.max(Date.now(), nextExpiryMs))
        } else {
          await this.ctx.storage.deleteAlarm()
        }
      },
      getSnapshot: async (id) => {
        const row = sql
          .exec<{ data: string }>('SELECT data FROM snapshots WHERE id = ?', id)
          .toArray()[0]
        return row ? (JSON.parse(row.data) as StoredSnapshot) : null
      },
      listSnapshots: async (sandboxId) =>
        sql
          .exec<{ data: string }>(
            'SELECT data FROM snapshots WHERE sandbox = ?',
            sandboxId,
          )
          .toArray()
          .map((row) => JSON.parse(row.data) as StoredSnapshot),
      putSnapshot: async (record) => {
        sql.exec(
          'INSERT OR REPLACE INTO snapshots (id, sandbox, project, data) VALUES (?, ?, ?, ?)',
          record.id,
          record.sandbox,
          record.project,
          JSON.stringify(record),
        )
      },
      deleteSnapshot: async (sandboxId, snapshotId) => {
        const existing = sql
          .exec<{ id: string }>(
            'SELECT id FROM snapshots WHERE id = ? AND sandbox = ?',
            snapshotId,
            sandboxId,
          )
          .toArray()
        sql.exec(
          'DELETE FROM snapshots WHERE id = ? AND sandbox = ?',
          snapshotId,
          sandboxId,
        )
        return existing.length > 0
      },
      getIdempotent: async (project, key) => {
        const row = sql
          .exec<{ response: string }>(
            'SELECT response FROM idempotency WHERE op_key = ? AND project = ?',
            key,
            project,
          )
          .toArray()[0]
        return row ? (JSON.parse(row.response) as IdempotentEntry) : null
      },
      putIdempotent: async (project, key, entry) => {
        sql.exec(
          'INSERT OR REPLACE INTO idempotency (op_key, project, response, created_at) VALUES (?, ?, ?, ?)',
          key,
          project,
          JSON.stringify(entry),
          new Date().toISOString(),
        )
      },
    }
    return this.controlStore
  }

  protected async resolveEnvOverrides(): Promise<
    Partial<CloudflareWorkerEnv<undefined, HermitboxContainer>>
  > {
    return {}
  }

  override async alarm(): Promise<void> {
    const overrides = await this.resolveEnvOverrides()
    const origin = (
      overrides.HERMITBOX_PUBLIC_ORIGIN ??
      this.env.HERMITBOX_PUBLIC_ORIGIN ??
      'https://control.internal'
    ).replace(/\/$/, '')
    const backend = new CloudflareContainerBackend(this.host(origin, overrides))
    const nextMs = await reapExpiredSandboxes(this.store(), backend)
    if (nextMs !== null) {
      await this.ctx.storage.setAlarm(Math.max(Date.now(), nextMs))
    } else {
      await this.ctx.storage.deleteAlarm()
    }
  }

  private containerStub(id: string) {
    return this.env.HERMITBOX_CONTAINER.get(
      this.env.HERMITBOX_CONTAINER.idFromName(id),
    )
  }

  private backupGateway(): DirectoryBackupGatewayBinding | undefined {
    return (
      this.env.DIRECTORY_BACKUP_GATEWAY ??
      (
        this.ctx as unknown as {
          exports?: { DirectoryBackupGateway?: DirectoryBackupGatewayBinding }
        }
      ).exports?.DirectoryBackupGateway
    )
  }

  private host(
    requestOrigin: string,
    overrides: Partial<CloudflareWorkerEnv<undefined, HermitboxContainer>> = {},
  ): CloudflareContainerHost {
    const envImages =
      overrides.HERMITBOX_CONTAINER_IMAGES ??
      this.env.HERMITBOX_CONTAINER_IMAGES
    const schedulingPolicy =
      overrides.HERMITBOX_SCHEDULING_POLICY ??
      this.env.HERMITBOX_SCHEDULING_POLICY
    const rawAliases =
      overrides.HERMITBOX_CONTAINER_IMAGE_ALIASES ??
      this.env.HERMITBOX_CONTAINER_IMAGE_ALIASES
    const edgeDomain =
      overrides.HERMITBOX_EDGE_DOMAIN ?? this.env.HERMITBOX_EDGE_DOMAIN
    return {
      declaredImages: async () => {
        if (envImages) {
          return JSON.parse(envImages) as Record<string, string>
        }
        const probe = this.containerStub('__images__')
        const found = await probe.declaredImages()
        if (Object.keys(found).length > 0) return found
        return schedulingPolicy === 'durable_object'
          ? { default: CLOUDFLARE_MANAGED_IMAGE }
          : { default: 'default' }
      },
      imageAliases: rawAliases
        ? (JSON.parse(rawAliases) as Record<string, string>)
        : undefined,
      configuredInstanceType: () =>
        this.containerStub('__images__').configuredInstanceType(),
      instance: (id) => {
        const stub = this.containerStub(id)
        return withBackendErrors({
          readRecord: () => stub.readRecord(),
          startWithGeneration: (generation, config) =>
            stub.startWithGeneration(id, generation, config),
          endpoint: async (port): Promise<ContainerEndpoint> => {
            if (edgeDomain) {
              const host = `${id}-${port}.${edgeDomain}`
              return { port, host, url: `https://${host}`, protocol: 'https' }
            }
            const parsed = new URL(requestOrigin)
            const pathUrl = `${parsed.origin}/_ports/${encodeURIComponent(id)}/${port}`
            return {
              port,
              host: parsed.host,
              url: pathUrl,
              protocol: parsed.protocol === 'https:' ? 'https' : 'http',
            }
          },
          waitForPorts: (ports, options) =>
            stub.waitPorts(ports, options?.timeoutMs),
          signal: (sig, generation) => stub.signalInstance(sig, generation),
          sleep: (generation) => stub.sleepInstance(generation),
          wake: (generation) => stub.wakeInstance(generation),
          destroy: (generation) => stub.destroyInstance(generation),
          exec: (req) => stub.runExec(req),
          setInactivityTimeout: (idleSeconds) =>
            stub.setInactivity(idleSeconds),
          updateEgress: (egress, generation) =>
            stub.setEgressPolicy(egress, generation),
          snapshot: (sandboxId) => stub.snapshotData(sandboxId),
          restore: (_sandboxId, snapshotId, generation) =>
            stub.restoreData(snapshotId, generation),
        })
      },
      deleteSnapshot: async (snapshotId) => {
        const bucket = this.env.SNAPSHOTS
        if (!bucket) return false
        const metaKey = `${SNAPSHOT_PREFIX}records/${snapshotId}.json`
        const metaObj = await bucket.get(metaKey)
        const gateway = this.backupGateway()
        if (metaObj && gateway) {
          const record = (await metaObj.json()) as DirectoryBackupRecord
          const dummyContainer = this.containerStub('__backup_delete__')
          await new DirectoryBackup(dummyContainer as never, gateway, {
            binding: 'SNAPSHOTS',
            prefix: SNAPSHOT_PREFIX,
          }).delete(record)
          await bucket.delete(metaKey)
          return true
        }
        await bucket.delete(`${SNAPSHOT_PREFIX}${snapshotId}.tar.gz`)
        return true
      },
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const overrides = await this.resolveEnvOverrides()
    const apiKey = overrides.HERMITBOX_API_KEY ?? this.env.HERMITBOX_API_KEY
    const publicOrigin =
      overrides.HERMITBOX_PUBLIC_ORIGIN ?? this.env.HERMITBOX_PUBLIC_ORIGIN
    const edgeDomain =
      overrides.HERMITBOX_EDGE_DOMAIN ?? this.env.HERMITBOX_EDGE_DOMAIN
    const project = overrides.HERMITBOX_PROJECT ?? this.env.HERMITBOX_PROJECT
    const tokenSecret = tokenSecretFor({
      HERMITBOX_API_KEY: apiKey,
      HERMITBOX_TOKEN_SECRET:
        overrides.HERMITBOX_TOKEN_SECRET ?? this.env.HERMITBOX_TOKEN_SECRET,
    } as CloudflareWorkerEnv<undefined, HermitboxContainer>)
    const url = new URL(request.url)
    const origin = (publicOrigin ?? url.origin).replace(/\/$/, '')
    const backend = new CloudflareContainerBackend(this.host(origin, overrides))
    return handleControlRequest(request, {
      apiKey,
      tokenSecret,
      project,
      backend,
      store: this.store(),
      edgeDomain,
      publicOrigin,
      data: async (sandbox, req) => {
        if (sandbox.state !== 'running') {
          return Response.json(
            {
              error: {
                code: 'not_running',
                message: 'Wake the Cloudflare Container before accessing files',
              },
            },
            { status: StatusCodes.CONFLICT },
          )
        }
        const incoming = new URL(req.url)
        const op = incoming.pathname.split('/data/')[1] ?? 'content'
        const forwarded = new URL(
          `/_hermitbox/files/${op}${incoming.search}`,
          incoming.origin,
        )
        const headers = new Headers(req.headers)
        headers.set('x-hermitbox-epoch', String(sandbox.generation))
        return this.containerStub(sandbox.id).fetch(
          new Request(forwarded.toString(), {
            method: req.method,
            headers,
            body: req.body,
          }),
        )
      },
    })
  }
}
