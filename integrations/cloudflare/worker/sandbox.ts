// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable Object extending `@cloudflare/containers`'s `Container` with
 * `@cloudflare/sandbox` `Files`/`DirectoryBackup`, durable SQLite generation
 * fencing, `/data` snapshot capture/restore to R2, and `/_hermitbox/*` agent HTTP
 * handling. Falls back to `ctx.container.exec` when an image omits `sandbox-shim`.
 *
 * This module does not expose external authentication or multi-sandbox placement
 * (`control.ts`).
 */

import { Container } from '@cloudflare/containers'
import {
  DirectoryBackup,
  type DirectoryBackupRecord,
  Files,
  SandboxProtocolError,
} from '@cloudflare/sandbox'
import {
  ContainerBackendError,
  type ContainerExecRequest,
  type ContainerExecResult,
  type ContainerInspection,
  type ContainerSignal,
  type ContainerSnapshotRecord,
  type ContainerState,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  type ContainerFileBridge,
  handleAgentRequest,
  ProcessRegistry,
  SANDBOX_DATA_DIR,
  type SandboxFileStatInfo,
} from '../src/agent-http.ts'
import type { CloudflareContainerBootConfig } from '../src/backend.ts'
import {
  assertCloudflareInstanceFits,
  type CloudflareEgressPolicy,
  type CloudflareInstanceTypeName,
  cloudflareGuaranteesFor,
  parseCloudflareInstanceType,
} from '../src/capabilities.ts'
import {
  buildBootEntrypoint,
  createNoFollowFallbackFiles,
  executeContainerCommand,
  RESTORE_READY_MARKER,
  spawnContainerCommand,
} from '../src/sandbox-exec.ts'
import { sealSecrets, unsealSecrets } from '../src/tokens.ts'
import {
  type CloudflareWorkerEnv,
  type DirectoryBackupGatewayBinding,
  tokenSecretFor,
} from './env.ts'

type PersistedContainerMeta = {
  id: string
  generation: number
  state: ContainerState
  config: CloudflareContainerBootConfig
  sealedSecrets?: string
  lastChangeMs: number
}

const DEFAULT_AGENT_PORT = 8080
const INACTIVITY_BACKSTOP_SECONDS = 30
const SNAPSHOT_PREFIX = 'snapshots/'
/** RFC 6455 section 7.4.1 WebSocket close status codes. */
const WS_NORMAL_CLOSURE = 1000
const WS_NO_STATUS = 1005
const WS_ABNORMAL_CLOSURE = 1006
const WS_INTERNAL_ERROR = 1011

function baseName(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function toFileKind(
  type:
    | 'file'
    | 'directory'
    | 'symlink'
    | 'blockDevice'
    | 'characterDevice'
    | 'fifo'
    | 'socket',
): SandboxFileStatInfo['kind'] {
  return type === 'file' || type === 'directory' || type === 'symlink'
    ? type
    : 'other'
}

function createContainerFileBridge(
  container: NonNullable<Container['ctx']['container']>,
): ContainerFileBridge {
  const sdkFiles = new Files(container)
  const fallback = createNoFollowFallbackFiles(container)
  return {
    readFile: async (path) => {
      try {
        const response = await sdkFiles.readFile(path)
        return new Uint8Array(await response.arrayBuffer())
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        return fallback.readFile(path)
      }
    },
    writeFile: async (path, data) => {
      try {
        await sdkFiles.writeFile(path, data)
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        await fallback.writeFile(path, data)
      }
    },
    removeFile: async (path) => {
      try {
        await sdkFiles.remove(path)
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        await fallback.removeFile(path)
      }
    },
    stat: async (path) => {
      try {
        const st = await sdkFiles.stat(path)
        return {
          name: baseName(path),
          kind: toFileKind(st.type),
          size: Number(st.size),
          modified: Math.floor(st.modifiedAt.getTime() / SDK_DEFAULTS.secondMs),
        }
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        return fallback.stat(path)
      }
    },
    list: async (path) => {
      try {
        const entries = await sdkFiles.readDirectory(path)
        return entries.map((entry) => ({
          name: entry.name,
          kind: toFileKind(entry.type),
          size: 0,
          modified: 0,
        }))
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        return fallback.list(path)
      }
    },
    mkdir: async (path) => {
      try {
        await sdkFiles.mkdir(path, { recursive: true })
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        await fallback.mkdir(path)
      }
    },
    move: async (from, to) => {
      try {
        await sdkFiles.rename(from, to)
      } catch (error) {
        if (!SandboxProtocolError.is(error)) throw error
        await fallback.move(from, to)
      }
    },
  }
}

async function captureSnapshotArchive(
  container: NonNullable<Container['ctx']['container']>,
  env: CloudflareWorkerEnv,
  sandboxId: string,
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
  if (gateway) {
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

export class HermitboxContainer extends Container<CloudflareWorkerEnv> {
  override defaultPort = DEFAULT_AGENT_PORT
  override sleepAfter = '5m'
  private readonly registry = new ProcessRegistry()
  private metaInitialized = false
  private lifecycleLock: Promise<void> = Promise.resolve()

  constructor(
    ...args: ConstructorParameters<typeof Container<CloudflareWorkerEnv>>
  ) {
    super(...args)
    const meta = this.loadMeta()
    if (meta?.config.idleSeconds !== undefined) {
      this.sleepAfter = `${meta.config.idleSeconds}s`
    }
  }

  private async withLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleLock
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    this.lifecycleLock = previous.then(() => gate)
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private ensureMetaTable() {
    if (this.metaInitialized) return
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS container_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
    )
    this.metaInitialized = true
  }

  private loadMeta(): PersistedContainerMeta | null {
    this.ensureMetaTable()
    const rows = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM container_meta WHERE k = 'meta'")
      .toArray()
    const raw = rows[0]?.v
    return raw ? (JSON.parse(raw) as PersistedContainerMeta) : null
  }

  private saveMeta(meta: PersistedContainerMeta) {
    this.ensureMetaTable()
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO container_meta (k, v) VALUES ('meta', ?)",
      JSON.stringify(meta),
    )
  }

  private requireContainer(): NonNullable<Container['ctx']['container']> {
    const native = this.ctx.container
    if (!native) {
      throw new ContainerBackendError(
        'backend_failed',
        'Cloudflare Container binding is unavailable on this Durable Object',
      )
    }
    return native
  }

  private inspectionOf(meta: PersistedContainerMeta): ContainerInspection {
    return {
      id: meta.id,
      generation: meta.generation,
      state: meta.state,
      backend: { engine: 'cloudflare', rootless: true },
      isolation: 'container',
      guarantees: cloudflareGuaranteesFor(meta.config.egress.hostFirewall),
      image: meta.config.image,
      lastChangeMs: meta.lastChangeMs,
    }
  }

  private assertGeneration(
    meta: PersistedContainerMeta | null,
    generation?: number,
  ) {
    if (!meta) {
      throw new ContainerBackendError('not_found', 'Container record not found')
    }
    if (generation !== undefined && meta.generation !== generation) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Container generation ${generation} was fenced by generation ${meta.generation}`,
        String(generation),
      )
    }
    return meta
  }

  private isDurableObjectPolicy(): boolean {
    return (
      this.env.HERMITBOX_SCHEDULING_POLICY === 'durable_object' ||
      Boolean(
        this.ctx.container &&
          Object.keys(this.ctx.container.images ?? {}).length > 0,
      )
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

  async declaredImages(): Promise<Record<string, string>> {
    const raw = this.ctx.container?.images
    return raw ? { ...raw } : {}
  }

  async configuredInstanceType(): Promise<
    CloudflareInstanceTypeName | undefined
  > {
    if (this.isDurableObjectPolicy()) return undefined
    return parseCloudflareInstanceType(this.env.HERMITBOX_INSTANCE_TYPE)
  }

  async readRecord(): Promise<ContainerInspection | null> {
    const meta = this.loadMeta()
    if (!meta) return null
    const runtime = await this.getState()
    const running = Boolean(this.ctx.container?.running)
    const state: ContainerState = running
      ? 'running'
      : meta.state === 'sleeping'
        ? 'sleeping'
        : 'stopped'
    return {
      ...this.inspectionOf({ ...meta, state }),
      exitCode:
        !running && runtime.status === 'stopped_with_code'
          ? runtime.exitCode
          : undefined,
    }
  }

  async startWithGeneration(
    id: string,
    generation: number,
    config: CloudflareContainerBootConfig,
  ): Promise<ContainerInspection> {
    return this.withLifecycleLock(() =>
      this.startWithGenerationLocked(id, generation, config),
    )
  }

  private async startWithGenerationLocked(
    id: string,
    generation: number,
    config: CloudflareContainerBootConfig,
  ): Promise<ContainerInspection> {
    const existing = this.loadMeta()
    if (existing && existing.generation > generation) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Container ${id} generation ${generation} was fenced by generation ${existing.generation}`,
        String(generation),
      )
    }

    const durableObjectPolicy = this.isDurableObjectPolicy()
    if (!durableObjectPolicy) {
      assertCloudflareInstanceFits(
        config.instanceType,
        parseCloudflareInstanceType(this.env.HERMITBOX_INSTANCE_TYPE),
      )
    }

    const bootEnv =
      config.env || config.secrets
        ? { ...(config.env ?? {}), ...(config.secrets ?? {}) }
        : undefined
    const persistedConfig: CloudflareContainerBootConfig = {
      ...config,
      secrets: undefined,
      snapshotId: undefined,
    }
    const freshlySealed =
      config.secrets && Object.keys(config.secrets).length > 0
        ? await sealSecrets(tokenSecretFor(this.env), id, config.secrets)
        : undefined

    const latest = this.loadMeta()
    if (latest && latest.generation > generation) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Container ${id} generation ${generation} was fenced by generation ${latest.generation}`,
        String(generation),
      )
    }
    if (existing && !latest) {
      throw new ContainerBackendError(
        'not_found',
        `Container ${id} was destroyed concurrently`,
        id,
      )
    }
    if (!existing && latest) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Container ${id} generation ${generation} was fenced by generation ${latest.generation}`,
        String(generation),
      )
    }
    const sealedSecrets = freshlySealed ?? latest?.sealedSecrets

    const bootEntrypoint = buildBootEntrypoint(config.entrypoint, {
      workdir: config.workdir,
      waitForRestoreMarker: config.snapshotId
        ? RESTORE_READY_MARKER
        : undefined,
    })

    this.interceptHttps = config.egress.interceptHttps
    this.enableInternet = config.egress.enableInternet
    this.envVars = bootEnv
    this.entrypoint = bootEntrypoint
    this.labels = config.labels
    if (config.idleSeconds !== undefined) {
      this.sleepAfter = `${config.idleSeconds}s`
    }

    const meta: PersistedContainerMeta = {
      id,
      generation,
      state: 'running',
      config: persistedConfig,
      sealedSecrets,
      lastChangeMs: Date.now(),
    }
    this.saveMeta(meta)

    try {
      if (durableObjectPolicy && this.ctx.container) {
        this.ctx.container.start({
          image: config.image,
          instance: config.instanceType,
          enableInternet: config.egress.enableInternet,
          env: bootEnv,
          entrypoint: bootEntrypoint,
          labels: config.labels,
        })
        if (config.egress.allowedHosts !== undefined) {
          await this.setAllowedHosts(config.egress.allowedHosts)
        }
        if (config.egress.deniedHosts !== undefined) {
          await this.setDeniedHosts(config.egress.deniedHosts)
        }
        await this.scheduleNextAlarm()
        this.renewActivityTimeout()
      } else {
        if (config.egress.allowedHosts !== undefined) {
          this.allowedHosts = config.egress.allowedHosts
          await this.setAllowedHosts(config.egress.allowedHosts)
        }
        if (config.egress.deniedHosts !== undefined) {
          this.deniedHosts = config.egress.deniedHosts
          await this.setDeniedHosts(config.egress.deniedHosts)
        }
        await this.start({
          enableInternet: config.egress.enableInternet,
          envVars: bootEnv,
          entrypoint: bootEntrypoint,
          labels: config.labels,
        })
        this.renewActivityTimeout()
      }
      if (config.idleSeconds !== undefined && this.ctx.container?.running) {
        await this.ctx.container.setInactivityTimeout(
          (config.idleSeconds + INACTIVITY_BACKSTOP_SECONDS) *
            SDK_DEFAULTS.secondMs,
        )
      }
    } catch (error) {
      const current = this.loadMeta()
      if (!current || current.generation <= generation) {
        if (!existing) {
          await this.destroy().catch(() => undefined)
          const afterDestroy = this.loadMeta()
          if (!afterDestroy || afterDestroy.generation <= generation) {
            this.ensureMetaTable()
            this.ctx.storage.sql.exec('DELETE FROM container_meta')
          }
        } else {
          this.saveMeta(existing)
        }
      }
      throw error
    }

    return this.inspectionOf(meta)
  }

  async waitPorts(ports: readonly number[], timeoutMs?: number): Promise<void> {
    for (const port of ports) {
      const interval = 250
      const retries = timeoutMs
        ? Math.max(1, Math.ceil(timeoutMs / interval))
        : 40
      await this.waitForPort({
        portToCheck: port,
        retries,
        waitInterval: interval,
      })
    }
  }

  async signalInstance(
    signal: ContainerSignal,
    generation?: number,
  ): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.assertGeneration(this.loadMeta(), generation)
      await this.stop(signal)
      const after = this.loadMeta()
      if (after && after.generation === meta.generation) {
        this.saveMeta({
          ...after,
          state: 'stopped',
          lastChangeMs: Date.now(),
        })
      }
    })
  }

  async sleepInstance(generation?: number): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.assertGeneration(this.loadMeta(), generation)
      await this.stop('SIGTERM')
      const after = this.loadMeta()
      if (after && after.generation === meta.generation) {
        this.saveMeta({
          ...after,
          state: 'sleeping',
          lastChangeMs: Date.now(),
        })
      }
    })
  }

  override async onActivityExpired(): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.loadMeta()
      if (!meta) return
      if (meta.state !== 'running') return
      if (this.ctx.container?.running) {
        await this.stop('SIGTERM')
      }
      const after = this.loadMeta()
      if (
        after &&
        after.generation === meta.generation &&
        after.state === 'running'
      ) {
        this.saveMeta({
          ...after,
          state: 'sleeping',
          lastChangeMs: Date.now(),
        })
      }
    })
  }

  private async wakeLocked(
    meta: PersistedContainerMeta,
  ): Promise<ContainerInspection> {
    const secrets = meta.sealedSecrets
      ? await unsealSecrets(
          tokenSecretFor(this.env),
          meta.id,
          meta.sealedSecrets,
        )
      : undefined
    this.assertGeneration(this.loadMeta(), meta.generation)
    const started = await this.startWithGenerationLocked(
      meta.id,
      meta.generation,
      secrets ? { ...meta.config, secrets } : meta.config,
    )
    if (meta.config.ports?.length) {
      await this.waitPorts(meta.config.ports)
    }
    return started
  }

  async wakeInstance(generation?: number): Promise<ContainerInspection> {
    return this.withLifecycleLock(() =>
      this.wakeLocked(this.assertGeneration(this.loadMeta(), generation)),
    )
  }

  private wakeIfSleeping(expectedGeneration: number): Promise<boolean> {
    return this.withLifecycleLock(async () => {
      const meta = this.loadMeta()
      if (!meta || meta.generation !== expectedGeneration) return false
      if (meta.state === 'running') {
        return Boolean(this.ctx.container?.running)
      }
      if (meta.state !== 'sleeping') return false
      const secrets = meta.sealedSecrets
        ? await unsealSecrets(
            tokenSecretFor(this.env),
            meta.id,
            meta.sealedSecrets,
          )
        : undefined
      const latest = this.loadMeta()
      if (
        !latest ||
        latest.generation !== expectedGeneration ||
        latest.state !== 'sleeping'
      ) {
        return false
      }
      await this.startWithGenerationLocked(
        latest.id,
        latest.generation,
        secrets ? { ...latest.config, secrets } : latest.config,
      )
      if (latest.config.ports?.length) {
        await this.waitPorts(latest.config.ports)
      }
      return true
    })
  }

  async destroyInstance(generation?: number): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.loadMeta()
      if (!meta) return
      if (generation !== undefined && meta.generation !== generation) {
        throw new ContainerBackendError(
          'generation_fenced',
          `Container generation ${generation} was fenced by generation ${meta.generation}`,
          String(generation),
        )
      }
      await this.destroy()
      const after = this.loadMeta()
      if (after && after.generation === meta.generation) {
        this.ensureMetaTable()
        this.ctx.storage.sql.exec('DELETE FROM container_meta')
      }
    })
  }

  async setEgressPolicy(
    egress: CloudflareEgressPolicy,
    generation?: number,
  ): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.assertGeneration(this.loadMeta(), generation)
      this.saveMeta({
        ...meta,
        config: { ...meta.config, egress },
        lastChangeMs: Date.now(),
      })
    })
  }

  async setInactivity(idleSeconds: number): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.assertGeneration(this.loadMeta())
      this.sleepAfter = `${idleSeconds}s`
      this.renewActivityTimeout()
      this.saveMeta({
        ...meta,
        config: { ...meta.config, idleSeconds },
        lastChangeMs: Date.now(),
      })
      if (this.ctx.container?.running) {
        await this.scheduleNextAlarm()
        await this.ctx.container.setInactivityTimeout(
          (idleSeconds + INACTIVITY_BACKSTOP_SECONDS) * SDK_DEFAULTS.secondMs,
        )
      }
    })
  }

  async runExec(request: ContainerExecRequest): Promise<ContainerExecResult> {
    this.renewActivityTimeout()
    const meta = this.loadMeta()
    return executeContainerCommand(this.requireContainer(), {
      ...request,
      cwd: request.cwd ?? meta?.config.workdir,
    })
  }

  async readContainerLogs(): Promise<string> {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Cloudflare Containers do not expose programmatic container entrypoint log retrieval to Workers',
      'logs',
      'Inspect container logs via Cloudflare Workers Logs / wrangler tail, stream process output through box.run()/box.spawn(), or run on a Hermitbox Linux host.',
    )
  }

  async snapshotData(sandboxId: string): Promise<ContainerSnapshotRecord> {
    return captureSnapshotArchive(
      this.requireContainer(),
      this.env,
      sandboxId,
      this.backupGateway(),
    )
  }

  async restoreData(snapshotId: string, generation?: number): Promise<void> {
    this.assertGeneration(this.loadMeta(), generation)
    const bucket = this.env.SNAPSHOTS
    if (!bucket) {
      throw new ContainerBackendError(
        'unsupported_capability',
        'R2 SNAPSHOTS bucket binding is required to restore snapshots',
        'SNAPSHOTS',
      )
    }
    const container = this.requireContainer()
    const metaObj = await bucket.get(
      `${SNAPSHOT_PREFIX}records/${snapshotId}.json`,
    )
    const gateway = this.backupGateway()
    if (metaObj && gateway) {
      const record = (await metaObj.json()) as DirectoryBackupRecord
      this.assertGeneration(this.loadMeta(), generation)
      const backup = new DirectoryBackup(container, gateway, {
        binding: 'SNAPSHOTS',
        prefix: SNAPSHOT_PREFIX,
      })
      await backup.restore(record, { dir: SANDBOX_DATA_DIR })
      this.assertGeneration(this.loadMeta(), generation)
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
    this.assertGeneration(this.loadMeta(), generation)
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
    this.assertGeneration(this.loadMeta(), generation)
    await signalContainerRestoreReady(container)
  }

  private serviceUnavailable(message: string): Response {
    return Response.json(
      {
        error: {
          code: 'not_running',
          message,
        },
      },
      { status: StatusCodes.SERVICE_UNAVAILABLE },
    )
  }

  private async forwardViaTcpPort(
    port: number,
    request: Request,
  ): Promise<Response> {
    const tcpPort = this.requireContainer().getTcpPort(port)
    const targetUrl = request.url.replace(/^https:/i, 'http:')
    const res = await tcpPort.fetch(targetUrl, request)
    if (!res.webSocket) return res
    const containerWs = res.webSocket
    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    containerWs.accept()
    server.accept()
    server.addEventListener('message', async (event) => {
      this.renewActivityTimeout()
      try {
        const data =
          event.data instanceof Blob
            ? await event.data.arrayBuffer()
            : event.data
        containerWs.send(data)
      } catch {
        server.close(
          WS_INTERNAL_ERROR,
          'Failed to forward message to container',
        )
      }
    })
    containerWs.addEventListener('message', async (event) => {
      this.renewActivityTimeout()
      try {
        const data =
          event.data instanceof Blob
            ? await event.data.arrayBuffer()
            : event.data
        server.send(data)
      } catch {
        containerWs.close(
          WS_INTERNAL_ERROR,
          'Failed to forward message to client',
        )
      }
    })
    server.addEventListener('close', (event) => {
      const code =
        event.code === WS_NO_STATUS || event.code === WS_ABNORMAL_CLOSURE
          ? WS_NORMAL_CLOSURE
          : event.code
      containerWs.close(code, event.reason)
    })
    containerWs.addEventListener('close', (event) => {
      const code =
        event.code === WS_NO_STATUS || event.code === WS_ABNORMAL_CLOSURE
          ? WS_NORMAL_CLOSURE
          : event.code
      server.close(code, event.reason)
    })
    server.addEventListener('error', () => {
      containerWs.close(WS_INTERNAL_ERROR, 'Client WebSocket error')
    })
    containerWs.addEventListener('error', () => {
      server.close(WS_INTERNAL_ERROR, 'Container WebSocket error')
    })
    return new Response(null, {
      status: res.status,
      webSocket: client,
      headers: res.headers,
    })
  }

  async forwardPort(port: number, request: Request): Promise<Response> {
    const meta = this.loadMeta()
    if (!meta?.config.publicPorts?.includes(port)) {
      return Response.json(
        {
          error: {
            code: 'not_found',
            message: `Port ${port} is not publicly exposed`,
          },
        },
        { status: StatusCodes.NOT_FOUND },
      )
    }
    if (meta.state === 'stopped') {
      return this.serviceUnavailable(
        'Sandbox is stopped; call start or wake before accessing exposed ports',
      )
    }
    if (meta.state === 'sleeping') {
      const woke = await this.wakeIfSleeping(meta.generation)
      if (!woke) {
        return this.serviceUnavailable('Sandbox is not running')
      }
    } else if (!this.ctx.container?.running) {
      const current = this.loadMeta()
      if (current?.state === 'sleeping') {
        const woke = await this.wakeIfSleeping(current.generation)
        if (!woke) {
          return this.serviceUnavailable('Sandbox is not running')
        }
      } else {
        return this.serviceUnavailable(
          'Sandbox is not running; call start before accessing exposed ports',
        )
      }
    }
    const latest = this.loadMeta()
    if (!latest) {
      return this.serviceUnavailable('Sandbox is not running')
    }
    if (
      latest.state !== 'running' ||
      !latest.config.publicPorts?.includes(port) ||
      !this.ctx.container?.running
    ) {
      return this.serviceUnavailable('Sandbox is not running')
    }
    this.renewActivityTimeout()
    if (this.isDurableObjectPolicy()) {
      return this.forwardViaTcpPort(port, request)
    }
    return this.containerFetch(request, port)
  }

  private runAtGeneration<T>(
    expectedGeneration: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.withLifecycleLock(async () => {
      this.assertGeneration(this.loadMeta(), expectedGeneration)
      return fn()
    })
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/_hermitbox/')) {
      const meta = this.loadMeta()
      const epoch = request.headers.get('x-hermitbox-epoch')
      const expectedGeneration = epoch ? Number(epoch) : Number.NaN
      if (
        !meta ||
        !Number.isInteger(expectedGeneration) ||
        expectedGeneration !== meta.generation
      ) {
        return Response.json(
          {
            error: {
              code: 'unauthorized',
              message: 'Sandbox token epoch is invalid or stale',
            },
          },
          { status: StatusCodes.UNAUTHORIZED },
        )
      }
      this.renewActivityTimeout()
      return handleAgentRequest(
        request,
        {
          exec: (req) => this.runExec(req),
          spawn: (req) => {
            const currentMeta = this.loadMeta()
            return spawnContainerCommand(this.requireContainer(), {
              ...req,
              cwd:
                req.cwd ?? currentMeta?.config.workdir ?? meta.config.workdir,
            })
          },
          files: createContainerFileBridge(this.requireContainer()),
          guardMutation: (fn) => this.runAtGeneration(expectedGeneration, fn),
          ports: async () => {
            const currentMeta = this.loadMeta()
            if (!currentMeta) {
              return []
            }
            return (currentMeta.config.ports ?? []).map((port) => ({
              port,
              slot: port,
              url: `${url.origin}/_ports/${encodeURIComponent(currentMeta.id)}/${port}`,
            }))
          },
        },
        this.registry,
      )
    }
    if (this.loadMeta()?.state === 'stopped') {
      return this.serviceUnavailable('Sandbox is stopped')
    }
    return super.fetch(request)
  }
}
