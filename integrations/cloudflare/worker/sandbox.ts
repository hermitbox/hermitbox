// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable Object extending `@cloudflare/containers`'s `Container` with
 * durable SQLite generation fencing, `/data` snapshot capture/restore to R2
 * (`snapshot-archive.ts`), and `/_hermitbox/*` agent HTTP handling
 * (`sandbox-agent.ts`). Falls back to `ctx.container.exec` when an image omits
 * `sandbox-shim`.
 *
 * This module does not expose external authentication or multi-sandbox placement
 * (`control.ts`).
 */

import { Container } from '@cloudflare/containers'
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
import { ProcessRegistry } from '../src/agent-http.ts'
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
  executeContainerCommand,
  INTERCEPT_CA_PATH,
  interceptCaEnv,
  probeSandboxShim,
  RESTORE_READY_MARKER,
  resumeHeldWorkload,
  SLEEP_MARKERS,
  withSandboxEnv,
} from '../src/sandbox-exec.ts'
import { sealSecrets, unsealSecrets } from '../src/tokens.ts'
import {
  type CloudflareWorkerEnv,
  type DirectoryBackupGatewayBinding,
  tokenSecretFor,
} from './env.ts'
import { handleSandboxAgentRequest } from './sandbox-agent.ts'
import {
  captureSnapshotArchive,
  cloneSnapshotArchive,
  deleteSnapshotArchive,
  interceptBackups,
  restoreSnapshotArchive,
  saveSleepArchive,
} from './snapshot-archive.ts'

type PersistedContainerMeta = {
  id: string
  generation: number
  state: ContainerState
  config: CloudflareContainerBootConfig
  sealedSecrets?: string
  lastChangeMs: number
  /** `/data` saved to R2 when it went to sleep, restored when it boots again. */
  sleepSnapshotId?: string
  /**
   * A sleep stopped the workload and holds the container, with `/data` only on
   * its disk until an archive is recorded; a wake runs the workload again.
   */
  held?: boolean
}

const DEFAULT_AGENT_PORT = 8080
const INACTIVITY_BACKSTOP_SECONDS = 30
/**
 * The longest `ctx.container.setInactivityTimeout` takes: Cloudflare's runtime
 * refuses more with "The maximum amount of time that a container can stay
 * disconnected from a Durable Object is 6 hours". A longer idle is still kept
 * by `sleepAfter`, which the Durable Object's alarm loop checks while it runs.
 */
const MAX_INACTIVITY_TIMEOUT_MS =
  6 * SDK_DEFAULTS.units.h * SDK_DEFAULTS.secondMs

/**
 * A sandbox's environment: its own variables and secrets, over what makes
 * Node and pip trust the CA that signs intercepted HTTPS when its egress has one.
 */
export function sandboxEnvOf(
  config: Pick<CloudflareContainerBootConfig, 'env' | 'egress'>,
  secrets: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const env = {
    ...interceptCaEnv(config.egress.interceptHttps),
    ...config.env,
    ...secrets,
  }
  return Object.keys(env).length ? env : undefined
}

/** The runtime's backstop for an idle of `idleSeconds`, within its limit. */
export function inactivityTimeoutMs(idleSeconds: number): number {
  return Math.min(
    (idleSeconds + INACTIVITY_BACKSTOP_SECONDS) * SDK_DEFAULTS.secondMs,
    MAX_INACTIVITY_TIMEOUT_MS,
  )
}
/**
 * How long a stop or a sleep waits after its signal before it destroys the
 * container: a PID 1 with no handler (`sleep`, `tail`) ignores SIGTERM.
 */
const STOP_GRACE_MS = 10 * SDK_DEFAULTS.secondMs
const STOP_POLL_MS = 100
/** RFC 6455 section 7.4.1 WebSocket close status codes. */
const WS_NORMAL_CLOSURE = 1000
const WS_NO_STATUS = 1005
const WS_ABNORMAL_CLOSURE = 1006
const WS_INTERNAL_ERROR = 1011

function serviceUnavailable(message: string): Response {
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

async function forwardViaTcpPort(
  container: NonNullable<Container['ctx']['container']>,
  port: number,
  request: Request,
  renewActivity: () => void,
): Promise<Response> {
  const tcpPort = container.getTcpPort(port)
  const targetUrl = request.url.replace(/^https:/i, 'http:')
  let res: Response
  try {
    res = await tcpPort.fetch(targetUrl, request)
  } catch {
    return serviceUnavailable('Sandbox port is not listening yet')
  }
  if (!res.webSocket) return res
  const containerWs = res.webSocket
  const pair = new WebSocketPair()
  const client = pair[0]
  const server = pair[1]
  containerWs.accept()
  server.accept()
  server.addEventListener('message', async (event) => {
    renewActivity()
    try {
      const data =
        event.data instanceof Blob ? await event.data.arrayBuffer() : event.data
      containerWs.send(data)
    } catch {
      server.close(WS_INTERNAL_ERROR, 'Failed to forward message to container')
    }
  })
  containerWs.addEventListener('message', async (event) => {
    renewActivity()
    try {
      const data =
        event.data instanceof Blob ? await event.data.arrayBuffer() : event.data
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

function inspectionOf(meta: PersistedContainerMeta): ContainerInspection {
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

function assertGeneration(
  meta: PersistedContainerMeta | null,
  generation?: number,
): PersistedContainerMeta {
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

function assertBootNotFenced(
  id: string,
  generation: number,
  meta: PersistedContainerMeta | null,
): void {
  if (meta && meta.generation > generation) {
    throw new ContainerBackendError(
      'generation_fenced',
      `Container ${id} generation ${generation} was fenced by generation ${meta.generation}`,
      String(generation),
    )
  }
}

function assertBootGeneration(
  id: string,
  generation: number,
  existing: PersistedContainerMeta | null,
  latest: PersistedContainerMeta | null,
): void {
  assertBootNotFenced(id, generation, latest)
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
}

function isDurableObjectPolicyFor(
  env: CloudflareWorkerEnv,
  container: Container['ctx']['container'] | undefined,
): boolean {
  return (
    env.HERMITBOX_SCHEDULING_POLICY === 'durable_object' ||
    Boolean(container && Object.keys(container.images ?? {}).length > 0)
  )
}

function backupGatewayFor(
  env: CloudflareWorkerEnv,
  ctx: Container<CloudflareWorkerEnv>['ctx'],
): DirectoryBackupGatewayBinding | undefined {
  return (
    env.DIRECTORY_BACKUP_GATEWAY ??
    (
      ctx as unknown as {
        exports?: { DirectoryBackupGateway?: DirectoryBackupGatewayBinding }
      }
    ).exports?.DirectoryBackupGateway
  )
}

function portNotExposed(port: number): Response {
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

export class HermitboxContainer extends Container<CloudflareWorkerEnv> {
  override defaultPort = DEFAULT_AGENT_PORT
  override sleepAfter = '5m'
  private readonly registry = new ProcessRegistry()
  private metaInitialized = false
  private lifecycleLock: Promise<void> = Promise.resolve()
  private shimProbe: Promise<boolean> | undefined
  protected stopGraceMs = STOP_GRACE_MS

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

  /** Whether this container's image ships `sandbox-shim`, asked once per boot. */
  private shimPresent(): Promise<boolean> {
    if (!this.shimProbe) {
      const probe = probeSandboxShim(this.requireContainer())
      this.shimProbe = probe
      probe.catch(() => {
        if (this.shimProbe === probe) this.shimProbe = undefined
      })
    }
    return this.shimProbe
  }

  /**
   * Sends `signal`, waits up to `stopGraceMs` for the container to exit, then
   * destroys it, so a stop or a sleep never leaves it running.
   */
  private async stopContainer(signal: ContainerSignal): Promise<void> {
    const native = this.ctx.container
    this.shimProbe = undefined
    if (!native?.running) return
    await this.stop(signal)
    const deadline = Date.now() + this.stopGraceMs
    while (native.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS))
    }
    if (native.running) await this.destroy()
  }

  /**
   * Stops the workload with the container held, then saves `/data` to R2,
   * so what the workload wrote on SIGTERM is kept. The hold is recorded before
   * the archive is written; the caller records the archive, then destroys it.
   */
  private saveDataForSleep(meta: PersistedContainerMeta): Promise<string> {
    return saveSleepArchive(this.requireContainer(), this.env, meta.id, {
      entrypoint: meta.config.entrypoint,
      stop: () => this.stop('SIGTERM'),
      graceMs: this.stopGraceMs,
      shimPresent: () => this.shimPresent(),
      held: () => {
        const current = this.loadMeta()
        if (current?.generation === meta.generation && !current.held) {
          this.saveMeta({ ...current, held: true })
        }
      },
      gateway: backupGatewayFor(this.env, this.ctx),
    })
  }

  private dropArchive(snapshotId: string | undefined): Promise<void> {
    return deleteSnapshotArchive(
      this.ctx.container,
      this.env,
      snapshotId,
      backupGatewayFor(this.env, this.ctx),
    )
  }

  async declaredImages(): Promise<Record<string, string>> {
    const raw = this.ctx.container?.images
    return raw ? { ...raw } : {}
  }

  async configuredInstanceType(): Promise<
    CloudflareInstanceTypeName | undefined
  > {
    if (isDurableObjectPolicyFor(this.env, this.ctx.container)) {
      return undefined
    }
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
      ...inspectionOf({ ...meta, state }),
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

  protected async resolveTokenSecret(): Promise<string> {
    return tokenSecretFor(this.env)
  }

  private async startWithGenerationLocked(
    id: string,
    generation: number,
    config: CloudflareContainerBootConfig,
  ): Promise<ContainerInspection> {
    const existing = this.loadMeta()
    assertBootNotFenced(id, generation, existing)

    const durableObjectPolicy = isDurableObjectPolicyFor(
      this.env,
      this.ctx.container,
    )
    if (!durableObjectPolicy) {
      assertCloudflareInstanceFits(
        config.instanceType,
        parseCloudflareInstanceType(this.env.HERMITBOX_INSTANCE_TYPE),
      )
    }

    const bootEnv = sandboxEnvOf(config, config.secrets)
    const persistedConfig: CloudflareContainerBootConfig = {
      ...config,
      secrets: undefined,
      snapshotId: undefined,
    }
    const freshlySealed =
      config.secrets && Object.keys(config.secrets).length > 0
        ? await sealSecrets(await this.resolveTokenSecret(), id, config.secrets)
        : undefined

    const latest = this.loadMeta()
    assertBootGeneration(id, generation, existing, latest)
    const sealedSecrets = freshlySealed ?? latest?.sealedSecrets
    const heldArchive = latest?.sleepSnapshotId
    const restoreHeld = heldArchive !== undefined && !config.snapshotId

    const bootEntrypoint = buildBootEntrypoint(config.entrypoint, {
      workdir: config.workdir,
      waitForRestoreMarker:
        config.snapshotId || restoreHeld ? RESTORE_READY_MARKER : undefined,
      supervise: SLEEP_MARKERS,
      trustCa: config.egress.interceptHttps ? INTERCEPT_CA_PATH : undefined,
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
      ...(heldArchive !== undefined ? { sleepSnapshotId: heldArchive } : {}),
    }
    this.saveMeta(meta)
    this.shimProbe = undefined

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
        // Before the egress catch-all, which takes every host after it.
        await interceptBackups(
          this.ctx.container,
          this.env,
          backupGatewayFor(this.env, this.ctx),
        )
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
          inactivityTimeoutMs(config.idleSeconds),
        )
      }
      if (restoreHeld) {
        await this.restoreArchive(heldArchive, generation)
        const restored = this.loadMeta()
        if (restored && restored.generation === generation) {
          this.saveMeta({ ...restored, sleepSnapshotId: undefined })
        }
        meta.sleepSnapshotId = undefined
      }
    } catch (error) {
      if (restoreHeld) await this.destroy().catch(() => undefined)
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

    if (restoreHeld && heldArchive !== undefined) {
      await this.dropArchive(heldArchive)
    }
    return inspectionOf(meta)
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
      const meta = assertGeneration(this.loadMeta(), generation)
      let saved: string | undefined
      if (
        signal !== 'SIGKILL' &&
        this.ctx.container?.running &&
        this.env.SNAPSHOTS &&
        meta.config.entrypoint?.length
      ) {
        saved = await this.saveDataForSleep(meta)
      } else {
        await this.stopContainer(signal)
      }
      const after = this.loadMeta()
      if (after && after.generation === meta.generation) {
        const previous = after.sleepSnapshotId
        this.saveMeta({
          ...after,
          state: 'stopped',
          lastChangeMs: Date.now(),
          held: undefined,
          ...(saved ? { sleepSnapshotId: saved } : {}),
        })
        if (saved) {
          if (previous && previous !== saved) await this.dropArchive(previous)
          await this.destroy()
        }
      } else if (saved) {
        await this.dropArchive(saved)
        await this.destroy()
      }
    })
  }

  async sleepInstance(generation?: number): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = assertGeneration(this.loadMeta(), generation)
      if (!this.ctx.container?.running) {
        await this.stopContainer('SIGTERM')
        this.markSleeping(meta.generation, undefined)
        return
      }
      const saved = await this.saveDataForSleep(meta)
      this.markSleeping(meta.generation, saved)
      await this.destroy()
    })
  }

  /**
   * Records a sleep, with the archive that holds its `/data` when one was
   * saved. A container ends only after this, so its disk outlives the archive
   * being recorded.
   */
  private markSleeping(generation: number, saved: string | undefined) {
    const after = this.loadMeta()
    if (!after || after.generation !== generation) {
      void this.dropArchive(saved)
      return
    }
    const previous = after.sleepSnapshotId
    this.saveMeta({
      ...after,
      state: 'sleeping',
      lastChangeMs: Date.now(),
      held: undefined,
      ...(saved ? { sleepSnapshotId: saved } : {}),
    })
    if (saved && previous && previous !== saved) {
      void this.dropArchive(previous)
    }
  }

  override async onActivityExpired(): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = this.loadMeta()
      if (!meta) return
      if (meta.state !== 'running') return
      let saved: string | undefined
      if (this.ctx.container?.running) {
        if (this.env.SNAPSHOTS && meta.config.entrypoint?.length) {
          try {
            saved = await this.saveDataForSleep(meta)
          } catch (error) {
            console.error('Inactivity sleep could not save /data', error)
            if (this.ctx.container?.running) {
              this.renewActivityTimeout()
              return
            }
          }
        }
        if (saved) {
          if (this.loadMeta()?.state === 'running') {
            this.markSleeping(meta.generation, saved)
          } else {
            void this.dropArchive(saved)
          }
          await this.destroy()
          return
        }
        await this.stopContainer('SIGTERM')
      }
      if (this.loadMeta()?.state !== 'running') return
      this.markSleeping(meta.generation, undefined)
    })
  }

  private async wakeLocked(
    meta: PersistedContainerMeta,
  ): Promise<ContainerInspection> {
    if (this.ctx.container?.running) {
      if (meta.state === 'running' && !meta.held) {
        return inspectionOf(meta)
      }
      await resumeHeldWorkload(this.requireContainer())
      const awake: PersistedContainerMeta = {
        ...meta,
        state: 'running',
        lastChangeMs: Date.now(),
        sleepSnapshotId: undefined,
        held: undefined,
      }
      this.saveMeta(awake)
      await this.dropArchive(meta.sleepSnapshotId)
      if (meta.config.ports?.length) {
        await this.waitPorts(meta.config.ports)
      }
      return inspectionOf(awake)
    }
    const secrets = meta.sealedSecrets
      ? await unsealSecrets(
          await this.resolveTokenSecret(),
          meta.id,
          meta.sealedSecrets,
        )
      : undefined
    assertGeneration(this.loadMeta(), meta.generation)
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
      this.wakeLocked(assertGeneration(this.loadMeta(), generation)),
    )
  }

  private wakeIfSleeping(expectedGeneration: number): Promise<boolean> {
    return this.withLifecycleLock(async () => {
      const meta = this.loadMeta()
      if (!meta || meta.generation !== expectedGeneration) return false
      if (meta.state === 'running') {
        if (!this.ctx.container?.running) return false
        if (meta.held) await this.wakeLocked(meta)
        return true
      }
      if (meta.state !== 'sleeping') return false
      await this.wakeLocked(meta)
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
        await this.dropArchive(after.sleepSnapshotId)
      }
    })
  }

  async setEgressPolicy(
    egress: CloudflareEgressPolicy,
    generation?: number,
  ): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = assertGeneration(this.loadMeta(), generation)
      this.saveMeta({
        ...meta,
        config: { ...meta.config, egress },
        lastChangeMs: Date.now(),
      })
    })
  }

  async setInactivity(idleSeconds: number): Promise<void> {
    await this.withLifecycleLock(async () => {
      const meta = assertGeneration(this.loadMeta())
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
          inactivityTimeoutMs(idleSeconds),
        )
      }
    })
  }

  /**
   * The sandbox's environment as its entrypoint got it, which every command
   * run in it inherits, as `docker exec` does on a Linux host: Cloudflare's
   * `container.exec` starts from the image's environment alone.
   */
  async sandboxEnv(): Promise<Record<string, string> | undefined> {
    const meta = this.loadMeta()
    if (!meta) return undefined
    const secrets = meta.sealedSecrets
      ? await unsealSecrets(
          await this.resolveTokenSecret(),
          meta.id,
          meta.sealedSecrets,
        )
      : undefined
    return sandboxEnvOf(meta.config, secrets)
  }

  async runExec(request: ContainerExecRequest): Promise<ContainerExecResult> {
    this.renewActivityTimeout()
    const meta = this.loadMeta()
    return executeContainerCommand(this.requireContainer(), {
      ...request,
      env: withSandboxEnv(await this.sandboxEnv(), request.env),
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
    if (!this.ctx.container?.running) {
      const meta = this.loadMeta()
      if (meta) {
        if (meta.sleepSnapshotId && this.env.SNAPSHOTS) {
          return cloneSnapshotArchive(
            this.env.SNAPSHOTS,
            meta.sleepSnapshotId,
            sandboxId,
          )
        }
        throw new ContainerBackendError(
          'not_running',
          'Sandbox is not running and has no saved /data backup to snapshot',
          sandboxId,
        )
      }
    }
    return captureSnapshotArchive(
      this.requireContainer(),
      this.env,
      sandboxId,
      await this.shimPresent(),
      backupGatewayFor(this.env, this.ctx),
    )
  }

  async restoreData(snapshotId: string, generation?: number): Promise<void> {
    await this.restoreArchive(snapshotId, generation)
    await this.withLifecycleLock(async () => {
      const current = this.loadMeta()
      if (!current) return
      if (generation !== undefined && current.generation !== generation) return
      if (!current.sleepSnapshotId) return
      const superseded = current.sleepSnapshotId
      this.saveMeta({
        ...current,
        sleepSnapshotId: undefined,
        lastChangeMs: Date.now(),
      })
      await this.dropArchive(superseded)
    })
  }

  private async restoreArchive(
    snapshotId: string,
    generation?: number,
  ): Promise<void> {
    const assertCurrent = () => assertGeneration(this.loadMeta(), generation)
    assertCurrent()
    await restoreSnapshotArchive(
      () => this.requireContainer(),
      this.env,
      snapshotId,
      assertCurrent,
      () => this.shimPresent(),
      backupGatewayFor(this.env, this.ctx),
    )
  }

  async forwardPort(port: number, request: Request): Promise<Response> {
    const meta = this.loadMeta()
    if (!meta?.config.publicPorts?.includes(port)) {
      return portNotExposed(port)
    }
    if (meta.state === 'stopped') {
      return serviceUnavailable(
        'Sandbox is stopped; call start or wake before accessing exposed ports',
      )
    }
    if (meta.state === 'sleeping' || meta.held) {
      const woke = await this.wakeIfSleeping(meta.generation)
      if (!woke) {
        return serviceUnavailable('Sandbox is not running')
      }
    } else if (!this.ctx.container?.running) {
      const current = this.loadMeta()
      if (current?.state === 'sleeping') {
        const woke = await this.wakeIfSleeping(current.generation)
        if (!woke) {
          return serviceUnavailable('Sandbox is not running')
        }
      } else {
        return serviceUnavailable(
          'Sandbox is not running; call start before accessing exposed ports',
        )
      }
    }
    const latest = this.loadMeta()
    if (!latest) {
      return serviceUnavailable('Sandbox is not running')
    }
    if (
      latest.state !== 'running' ||
      !latest.config.publicPorts?.includes(port) ||
      !this.ctx.container?.running
    ) {
      return serviceUnavailable('Sandbox is not running')
    }
    this.renewActivityTimeout()
    if (isDurableObjectPolicyFor(this.env, this.ctx.container)) {
      return forwardViaTcpPort(this.requireContainer(), port, request, () =>
        this.renewActivityTimeout(),
      )
    }
    try {
      return await this.containerFetch(request, port)
    } catch {
      return serviceUnavailable('Sandbox port is not listening yet')
    }
  }

  private runAtGeneration<T>(
    expectedGeneration: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.withLifecycleLock(async () => {
      assertGeneration(this.loadMeta(), expectedGeneration)
      return fn()
    })
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/_hermitbox/')) {
      return handleSandboxAgentRequest(request, url, {
        current: () => this.loadMeta(),
        container: () => this.requireContainer(),
        shimPresent: () => this.shimPresent(),
        exec: (req) => this.runExec(req),
        sandboxEnv: () => this.sandboxEnv(),
        atGeneration: (generation, fn) => this.runAtGeneration(generation, fn),
        renewActivity: () => this.renewActivityTimeout(),
        registry: this.registry,
      })
    }
    if (this.loadMeta()?.state === 'stopped') {
      return serviceUnavailable('Sandbox is stopped')
    }
    return super.fetch(request)
  }
}
