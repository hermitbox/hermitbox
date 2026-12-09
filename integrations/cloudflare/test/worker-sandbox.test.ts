// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit and integration tests exercising the real `HermitboxContainer` Durable
 * Object class against an in-memory SQLite/container runtime harness: stopped
 * vs sleeping public port forwarding, stopped network policy persistence onto
 * wake configuration, inactivity expiration transitions, and delayed-body
 * execution-time epoch fencing.
 *
 * This module does not cover live Cloudflare workerd deployment or HTTP routing
 * tests already in `control-lifecycle.test.ts`.
 */

import { Database } from 'bun:sqlite'
import { describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type {
  ContainerExecRequest,
  ContainerExecResult,
  ContainerSignal,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import {
  renderCloudflareWorkerBundle,
  WORKER_BUNDLE_PATH,
} from '../scripts/bundle.ts'
import {
  CLOUDFLARE_MANAGED_IMAGE,
  CloudflareContainerBackend,
  type CloudflareContainerBootConfig,
  type CloudflareContainerHost,
  type ControlStore,
  handleControlRequest,
  type StoredSandbox,
  type StoredSnapshot,
} from '../src/index.ts'
import {
  INTERCEPT_CA_PATH,
  RESTORE_READY_MARKER,
  resolvePosixSignal,
  SANDBOX_SHIM_PATH,
  SLEEP_MARKERS,
} from '../src/sandbox-exec.ts'

;(
  globalThis as { IdentityTransformStream?: typeof TransformStream }
).IdentityTransformStream ??= TransformStream

mock.module('cloudflare:workers', () => ({
  DurableObject: class DurableObject<Env = unknown> {
    ctx: unknown
    env: Env
    constructor(ctx: unknown, env: Env) {
      this.ctx = ctx
      this.env = env
    }
    sql(strings: TemplateStringsArray, ...values: unknown[]) {
      const query = strings.reduce(
        (acc, part, idx) => `${acc}${part}${idx < values.length ? '?' : ''}`,
        '',
      )
      return (
        this.ctx as {
          storage: {
            sql: {
              exec: (
                sqlQuery: string,
                ...args: unknown[]
              ) => { toArray: () => unknown[] }
            }
          }
        }
      ).storage.sql
        .exec(query, ...values)
        .toArray()
    }
  },
  WorkerEntrypoint: class WorkerEntrypoint<Env = unknown> {
    ctx: unknown
    env: Env
    constructor(ctx: unknown, env: Env) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

const sandboxWorkerPath = ['..', 'worker', 'sandbox.ts'].join('/')
const controlWorkerPath = ['..', 'worker', 'control.ts'].join('/')

type HermitboxContainerInstance = {
  sleepAfter: string | number
  configuredInstanceType(): Promise<string | undefined>
  readRecord(): Promise<
    Awaited<ReturnType<CloudflareContainerBackend['inspect']>>
  >
  startWithGeneration(
    id: string,
    generation: number,
    config: CloudflareContainerBootConfig,
  ): Promise<
    NonNullable<Awaited<ReturnType<CloudflareContainerBackend['inspect']>>>
  >
  waitPorts(ports: readonly number[], timeoutMs?: number): Promise<void>
  signalInstance(signal: ContainerSignal, generation?: number): Promise<void>
  sleepInstance(generation?: number): Promise<void>
  wakeInstance(
    generation?: number,
  ): Promise<
    NonNullable<Awaited<ReturnType<CloudflareContainerBackend['inspect']>>>
  >
  destroyInstance(generation?: number): Promise<void>
  setEgressPolicy(
    egress: CloudflareContainerBootConfig['egress'],
    generation?: number,
  ): Promise<void>
  setInactivity(idleSeconds: number): Promise<void>
  runExec(req: ContainerExecRequest): Promise<ContainerExecResult>
  snapshotData(sandboxId: string): Promise<{
    id: string
    sizeBytes: number
    at: string
    dir: string
  }>
  restoreData(snapshotId: string, generation?: number): Promise<void>
  forwardPort(port: number, request: Request): Promise<Response>
  onActivityExpired(): Promise<void>
  fetch(request: Request): Promise<Response>
  ctx: { waitUntil(p: Promise<unknown>): void }
}

const { HermitboxContainer } = (await import(sandboxWorkerPath)) as {
  HermitboxContainer: new (
    ctx: unknown,
    env: Record<string, unknown>,
  ) => HermitboxContainerInstance
}
const { HermitboxControl } = (await import(controlWorkerPath)) as {
  HermitboxControl: new (
    ctx: unknown,
    env: Record<string, unknown>,
  ) => { fetch(request: Request): Promise<Response> }
}

const API_KEY = 'hbx-worker-test-key'
const TOKEN_SECRET = 'hbx-worker-token-secret'

function createContainerHarness(
  id = 'sbx-worker-1',
  options?: {
    images?: Record<string, string>
    envOverrides?: Record<string, unknown>
    onGatewayLookup?: () => unknown
    onInterceptOutboundHttp?: (hostname: string) => void
    /** The image ships sandbox-shim (default true). */
    shim?: boolean
    /** The workload ignores SIGTERM: as PID 1 with no handler, or by trapping it. */
    ignoreSigterm?: boolean
  },
) {
  const db = new Database(':memory:')
  const r2 = new Map<string, Uint8Array<ArrayBuffer>>()
  const r2Control = { failPuts: false }
  const snapshotsBucket = {
    put: async (key: string, value: Uint8Array | ArrayBuffer | string) => {
      if (r2Control.failPuts) throw new Error('R2 is unavailable')
      r2.set(
        key,
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : new Uint8Array(value),
      )
    },
    get: async (key: string) => {
      const bytes = r2.get(key)
      if (!bytes) return null
      return {
        body: new Response(bytes).body,
        json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      }
    },
    delete: async (key: string) => {
      r2.delete(key)
    },
  }
  const kvStore = new Map<string, unknown>()
  const doStore = new Map<string, unknown>()
  const startConfigs: Array<Record<string, unknown>> = []
  const proxyProps: Array<Record<string, unknown>> = []
  const signals: number[] = []
  const inactivityTimeouts: number[] = []
  const portFetches: Array<{ port: number; url: string }> = []
  const execCommands: string[][] = []
  const execEnvs: Array<Record<string, string> | undefined> = []
  let currentAlarm: number | null = null
  let running = false
  let supervised = false
  let sleepRequested = false
  let quiesced = false
  let resumes = 0
  /** What `/data` holds on the running container's disk. */
  let workloadData = 'before'
  let resolveMonitor: (() => void) | undefined
  let monitorPromise: Promise<void> = new Promise((resolve) => {
    resolveMonitor = resolve
  })

  const sql = {
    exec: (query: string, ...args: unknown[]) => {
      const normalized = query.trimStart().toUpperCase()
      const stmt = db.query(query)
      let rows: unknown[] = []
      if (
        normalized.startsWith('SELECT') ||
        normalized.startsWith('PRAGMA') ||
        normalized.startsWith('WITH')
      ) {
        rows = stmt.all(...(args as never[]))
      } else {
        stmt.run(...(args as never[]))
      }
      return {
        toArray: () => rows,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      }
    },
  }

  const nativeContainer = {
    ...(options?.images ? { images: options.images } : {}),
    get running() {
      return running
    },
    start: (cfg: Record<string, unknown>) => {
      if (running) {
        throw new Error('The container is already up; it was started twice.')
      }
      startConfigs.push(cfg)
      running = true
      const entry = (cfg.entrypoint as string[] | undefined) ?? []
      supervised = entry.includes(SLEEP_MARKERS.requested)
      sleepRequested = false
      quiesced = false
      workloadData = 'before'
      monitorPromise = new Promise<void>((resolve) => {
        resolveMonitor = resolve
      })
    },
    monitor: () => monitorPromise,
    signal: (sig: number) => {
      signals.push(sig)
      if (options?.ignoreSigterm && sig === resolvePosixSignal('SIGTERM')) {
        return
      }
      // The workload writes what it holds on its way out.
      workloadData = 'flushed on SIGTERM'
      if (supervised && sleepRequested) {
        quiesced = true
        return
      }
      running = false
      resolveMonitor?.()
    },
    destroy: async () => {
      running = false
      resolveMonitor?.()
    },
    setInactivityTimeout: async (ms: number) => {
      if (ms > 6 * 3_600_000) throw new Error('Over the six-hour backstop.')
      inactivityTimeouts.push(ms)
    },
    interceptOutboundHttp: async (hostname: string) => {
      options?.onInterceptOutboundHttp?.(hostname)
    },
    interceptOutboundHttps: async () => undefined,
    interceptAllOutboundHttp: async () =>
      options?.onInterceptOutboundHttp?.('*'),
    getTcpPort: (port: number) => ({
      fetch: async (urlOrReq: string | Request) => {
        const url = typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url
        if (!url.startsWith('http://containerstarthealthcheck')) {
          portFetches.push({ port, url })
        }
        return Object.assign(
          new Response('port-ok', { status: StatusCodes.OK }),
          {
            webSocket: null,
          },
        )
      },
    }),
    exec: async (
      command: string[],
      execOptions?: {
        stdin?: ReadableStream<Uint8Array> | null
        env?: Record<string, string>
      },
    ) => {
      execCommands.push(command)
      execEnvs.push(execOptions?.env)
      if (command.includes('hermitbox-restore-tar') && execOptions?.stdin) {
        const archived = await new Response(execOptions.stdin).text()
        workloadData = archived.replace(/^tar of /, '')
      }
      const shim = options?.shim ?? true
      if (command[0] === SANDBOX_SHIM_PATH && !shim) {
        throw new Error(`No program at ${command[0]} in this image.`)
      }
      const probe = command.includes('hermitbox-shim-probe')
      const archive = command.includes('hermitbox-snapshot-tar')
      let exitCode = probe && !shim ? 1 : 0
      if (command[3] === 'hermitbox-sleep') {
        const script = command[2] ?? ''
        if (script.includes('test -s')) {
          sleepRequested = supervised
          exitCode = supervised ? 0 : 1
        } else if (command.includes(SLEEP_MARKERS.resume)) {
          if (quiesced) resumes += 1
          sleepRequested = false
          quiesced = false
        } else if (script.includes('kill -KILL')) {
          if (supervised && sleepRequested) quiesced = true
        } else if (script.includes('test -e')) {
          exitCode = quiesced ? 0 : 1
        }
      }
      const archived = `tar of ${workloadData}`
      return {
        stdin: null,
        stdout: null,
        stderr: null,
        output: async () => ({
          exitCode,
          stdout: archive
            ? new TextEncoder().encode(archived)
            : new Uint8Array(),
          stderr: new Uint8Array(),
        }),
        monitor: async () => undefined,
        kill: async () => undefined,
      }
    },
  }

  const ctx = {
    id: { toString: () => id },
    exports: {
      ContainerProxy: (opts: { props: Record<string, unknown> }) => {
        proxyProps.push(opts.props)
        return {}
      },
      get DirectoryBackupGateway() {
        return options?.onGatewayLookup?.()
      },
    },
    storage: {
      sql,
      kv: {
        get: (key: string) => kvStore.get(key),
        put: (key: string, value: unknown) => {
          kvStore.set(key, value)
        },
        delete: (key: string) => kvStore.delete(key),
      },
      get: async (key: string) => doStore.get(key),
      put: async (key: string, value: unknown) => {
        doStore.set(key, value)
      },
      getAlarm: async () => currentAlarm,
      setAlarm: async (ts: number) => {
        currentAlarm = ts
      },
      deleteAlarm: async () => {
        currentAlarm = null
      },
      sync: async () => undefined,
    },
    container: nativeContainer,
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    waitUntil: () => undefined,
  }

  const env = {
    HERMITBOX_TOKEN_SECRET: TOKEN_SECRET,
    HERMITBOX_API_KEY: API_KEY,
    HERMITBOX_EDGE_DOMAIN: 'cf.test',
    SNAPSHOTS: snapshotsBucket,
    ...options?.envOverrides,
  }

  const instance = new HermitboxContainer(ctx, env)

  return {
    id,
    instance,
    startConfigs,
    proxyProps,
    signals,
    inactivityTimeouts,
    portFetches,
    execCommands,
    execEnvs,
    r2,
    r2Control,
    isRunning: () => running,
    /** What `/data` holds on the running container's disk. */
    data: () => workloadData,
    /** How often the boot shell ran a held workload again. */
    resumes: () => resumes,
    simulateCrash: async () => {
      running = false
      resolveMonitor?.()
      await new Promise((resolve) => setTimeout(resolve, 10))
    },
  }
}

function createControlWithContainer(
  harness: ReturnType<typeof createContainerHarness>,
) {
  const sandboxes = new Map<string, StoredSandbox>()
  const snapshots = new Map<string, StoredSnapshot>()
  const idempotent = new Map<
    string,
    {
      fingerprint: string
      response: StoredSandbox['state'] extends string ? never : never
    }
  >()
  void idempotent

  const host: CloudflareContainerHost = {
    declaredImages: () => ({
      default: 'registry.cloudflare.com/test/node:24',
      node: 'registry.cloudflare.com/test/node:24',
    }),
    instance: (sandboxId) => ({
      readRecord: () => harness.instance.readRecord(),
      startWithGeneration: (generation, config) =>
        harness.instance.startWithGeneration(sandboxId, generation, config),
      endpoint: async (port) => ({
        port,
        host: `${sandboxId}-${port}.cf.test`,
        url: `https://${sandboxId}-${port}.cf.test`,
        protocol: 'https',
      }),
      waitForPorts: (ports, options) =>
        harness.instance.waitPorts(ports, options?.timeoutMs),
      signal: (sig, generation) =>
        harness.instance.signalInstance(sig, generation),
      sleep: (generation) => harness.instance.sleepInstance(generation),
      wake: (generation) => harness.instance.wakeInstance(generation),
      destroy: (generation) => harness.instance.destroyInstance(generation),
      exec: (req) => harness.instance.runExec(req),
      setInactivityTimeout: (idleSeconds) =>
        harness.instance.setInactivity(idleSeconds),
      updateEgress: (egress, generation) =>
        harness.instance.setEgressPolicy(egress, generation),
      snapshot: (targetId) => harness.instance.snapshotData(targetId),
      restore: (_sandboxId, snapshotId, generation) =>
        harness.instance.restoreData(snapshotId, generation),
    }),
  }

  const store: ControlStore = {
    getSandbox: async (id) => sandboxes.get(id) ?? null,
    findSandboxByName: async (project, name) =>
      [...sandboxes.values()].find(
        (s) => s.project === project && s.name === name,
      ) ?? null,
    listSandboxes: async (project) =>
      [...sandboxes.values()].filter((s) => s.project === project),
    putSandbox: async (rec) => {
      sandboxes.set(rec.id, rec)
    },
    deleteSandbox: async (id) => sandboxes.delete(id),
    getSnapshot: async (id) => snapshots.get(id) ?? null,
    listSnapshots: async (sandboxId) =>
      [...snapshots.values()].filter((s) => s.sandbox === sandboxId),
    putSnapshot: async (rec) => {
      snapshots.set(rec.id, rec)
    },
    deleteSnapshot: async () => false,
    getIdempotent: async () => null,
    putIdempotent: async () => undefined,
  }

  const backend = new CloudflareContainerBackend(host)
  const callControl = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    handleControlRequest(
      new Request(`https://cf.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${API_KEY}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      {
        apiKey: API_KEY,
        tokenSecret: TOKEN_SECRET,
        backend,
        store,
        edgeDomain: 'cf.test',
      },
    )

  return { sandboxes, callControl }
}

describe('HermitboxContainer Durable Object hardening', () => {
  test('rejects public port traffic when stopped or crashed and wakes sleeping sandboxes', async () => {
    const h = createContainerHarness('sbx-port-1')
    const baseConfig: CloudflareContainerBootConfig = {
      image: 'registry.cloudflare.com/test/node:24',
      imageKey: 'default',
      instanceType: 'lite',
      workdir: '/workspace',
      entrypoint: ['node', 'server.js'],
      ports: [3000],
      publicPorts: [3000],
      egress: {
        enableInternet: true,
        interceptHttps: false,
        hostFirewall: false,
      },
    }

    await h.instance.startWithGeneration(h.id, 1, baseConfig)
    expect(h.startConfigs).toHaveLength(1)

    await h.instance.signalInstance('SIGTERM', 1)
    const stoppedRes = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/hello'),
    )
    expect(stoppedRes.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect(
      ((await stoppedRes.json()) as { error: { code: string } }).error.code,
    ).toBe('not_running')
    expect(h.startConfigs).toHaveLength(1)
    expect(h.portFetches).toHaveLength(0)

    await h.instance.startWithGeneration(h.id, 2, baseConfig)
    expect(h.startConfigs).toHaveLength(2)
    await h.instance.sleepInstance(2)
    const wokeRes = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/hello'),
    )
    expect(wokeRes.status).toBe(StatusCodes.OK)
    expect(await wokeRes.text()).toBe('port-ok')
    expect(h.startConfigs).toHaveLength(3)
    expect(
      h.portFetches.some(
        (entry) => entry.port === 3000 && entry.url.endsWith('/hello'),
      ),
    ).toBe(true)

    const fetchesBeforeCrash = h.portFetches.length
    await h.simulateCrash()
    const crashedRes = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/after-crash'),
    )
    expect(crashedRes.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect(
      ((await crashedRes.json()) as { error: { code: string } }).error.code,
    ).toBe('not_running')
    expect(h.startConfigs).toHaveLength(3)
    expect(h.portFetches).toHaveLength(fetchesBeforeCrash)
  })

  test('propagates stopped network policy changes into wake configuration and guarantees', async () => {
    const h = createContainerHarness('sbx-net-wake')
    const { callControl } = createControlWithContainer(h)

    const created = await callControl('POST', '/v1/sandboxes', {
      image: 'node',
      network: 'internet',
      egress: { allow: ['api.github.com'] },
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id: sandboxId } = (await created.json()) as { id: string }
    expect(h.startConfigs).toHaveLength(1)
    expect(h.startConfigs[0]?.enableInternet).toBe(false)
    expect(h.proxyProps.at(-1)?.allowedHosts).toEqual(['api.github.com'])

    const stopped = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/stop`,
      {},
    )
    expect(stopped.status).toBe(StatusCodes.OK)

    const netNone = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/network`,
      {
        network: 'none',
      },
    )
    expect(netNone.status).toBe(StatusCodes.OK)
    const netNoneBody = (await netNone.json()) as {
      state: string
      guarantees: Record<string, boolean>
    }
    expect(netNoneBody.state).toBe('stopped')
    expect(netNoneBody.guarantees['host-firewall']).toBe(true)
    expect(h.startConfigs).toHaveLength(1)

    const wokenNone = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/wake`,
      {},
    )
    expect(wokenNone.status).toBe(StatusCodes.OK)
    const wokenNoneBody = (await wokenNone.json()) as {
      sandbox: { state: string; guarantees: Record<string, boolean> }
    }
    expect(wokenNoneBody.sandbox.state).toBe('running')
    expect(wokenNoneBody.sandbox.guarantees['host-firewall']).toBe(true)
    expect(h.startConfigs).toHaveLength(2)
    expect(h.startConfigs[1]?.enableInternet).toBe(false)
    expect(h.proxyProps.at(-1)?.allowedHosts).toEqual([])

    await callControl('POST', `/v1/sandboxes/${sandboxId}/stop`, {})
    const netInternet = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/network`,
      { network: 'internet' },
    )
    expect(netInternet.status).toBe(StatusCodes.OK)
    expect(h.startConfigs).toHaveLength(2)

    const wokenInternet = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/wake`,
      {},
    )
    expect(wokenInternet.status).toBe(StatusCodes.OK)
    const wokenInternetBody = (await wokenInternet.json()) as {
      sandbox: { guarantees: Record<string, boolean> }
    }
    expect(wokenInternetBody.sandbox.guarantees['host-firewall']).toBe(true)
    expect(h.startConfigs).toHaveLength(3)
    expect(h.startConfigs[2]?.enableInternet).toBe(false)
    expect(h.proxyProps.at(-1)?.allowedHosts).toEqual(['api.github.com'])
  })

  test('records inactivity expiration as sleeping while explicit stop remains stopped', async () => {
    const h = createContainerHarness('sbx-idle-1')
    const { callControl } = createControlWithContainer(h)

    const created = await callControl('POST', '/v1/sandboxes', {
      image: 'node',
      idle: 120,
      ports: [{ name: 'web', port: 3000, audience: 'public' }],
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id: sandboxId } = (await created.json()) as { id: string }
    expect(h.instance.sleepAfter).toBe('120s')
    expect(h.inactivityTimeouts.at(-1)).toBe(150_000)

    await h.instance.onActivityExpired()
    const sleepingRecord = await h.instance.readRecord()
    expect(sleepingRecord?.state).toBe('sleeping')

    const gotSleeping = await callControl('GET', `/v1/sandboxes/${sandboxId}`)
    expect(gotSleeping.status).toBe(StatusCodes.OK)
    expect(((await gotSleeping.json()) as { state: string }).state).toBe(
      'sleeping',
    )

    const wokePort = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/wake'),
    )
    expect(wokePort.status).toBe(StatusCodes.OK)
    expect(h.startConfigs).toHaveLength(2)

    await callControl('POST', `/v1/sandboxes/${sandboxId}/stop`, {})
    const stoppedRecord = await h.instance.readRecord()
    expect(stoppedRecord?.state).toBe('stopped')
    const rejected = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/no-wake'),
    )
    expect(rejected.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
  })

  test('fences delayed-body HermitboxContainer.fetch agent requests at execution time', async () => {
    const h = createContainerHarness('sbx-fetch-fence')
    const baseConfig: CloudflareContainerBootConfig = {
      image: 'registry.cloudflare.com/test/node:24',
      imageKey: 'default',
      instanceType: 'lite',
      workdir: '/workspace',
      egress: {
        enableInternet: true,
        interceptHttps: false,
        hostFirewall: false,
      },
    }

    await h.instance.startWithGeneration(h.id, 1, baseConfig)

    let sent = false
    let midBodyPromise: Promise<unknown> | undefined
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true
          midBodyPromise = h.instance.startWithGeneration(h.id, 2, baseConfig)
          await midBodyPromise
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({ command: ['echo', 'old'] }),
            ),
          )
          controller.close()
        }
      },
    })

    const res = await h.instance.fetch(
      new Request('https://cf.test/_hermitbox/processes', {
        method: 'POST',
        headers: {
          'x-hermitbox-epoch': '1',
          'content-type': 'application/json',
        },
        body,
      }),
    )
    await midBodyPromise
    expect(res.status).toBe(StatusCodes.CONFLICT)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'generation_fenced',
    )
    expect(h.execCommands).toHaveLength(0)
  })

  test('serves public ports and reports running for native multi-image starts', async () => {
    const h = createContainerHarness('sbx-multi-image', {
      images: { default: 'registry.cloudflare.com/test/node:24' },
    })

    await h.instance.startWithGeneration(h.id, 1, {
      image: 'registry.cloudflare.com/test/node:24',
      imageKey: 'default',
      instanceType: 'lite',
      workdir: '/workspace',
      ports: [3000],
      publicPorts: [3000],
      egress: {
        enableInternet: true,
        interceptHttps: false,
        hostFirewall: false,
      },
    })

    const inspection = await h.instance.readRecord()
    expect(inspection?.state).toBe('running')

    const res = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/multi-image'),
    )
    expect(res.status).toBe(StatusCodes.OK)
    expect(await res.text()).toBe('port-ok')
    expect(h.startConfigs).toHaveLength(1)
    expect(
      h.portFetches.some(
        (entry) => entry.port === 3000 && entry.url.endsWith('/multi-image'),
      ),
    ).toBe(true)
  })

  test('supports durable_object scheduling policy without declared images and forwards via getTcpPort directly', async () => {
    const h = createContainerHarness('sbx-do-policy', {
      envOverrides: {
        HERMITBOX_SCHEDULING_POLICY: 'durable_object',
      },
    })
    ;(
      h.instance as unknown as { containerFetch: () => Promise<Response> }
    ).containerFetch = async () => {
      throw new Error('Container.containerFetch should not run in DO policy')
    }

    expect(await h.instance.configuredInstanceType()).toBeUndefined()

    await h.instance.startWithGeneration(h.id, 1, {
      image: CLOUDFLARE_MANAGED_IMAGE,
      imageKey: 'default',
      instanceType: 'basic',
      workdir: '/data',
      ports: [8787],
      publicPorts: [8787],
      egress: {
        enableInternet: true,
        interceptHttps: false,
        hostFirewall: false,
      },
    })

    expect(h.startConfigs[0]?.image).toBe(CLOUDFLARE_MANAGED_IMAGE)
    expect(h.startConfigs[0]?.instance).toBe('basic')

    const res = await h.instance.forwardPort(
      8787,
      new Request('https://cf.test/do-direct'),
    )
    expect(res.status).toBe(StatusCodes.OK)
    expect(await res.text()).toBe('port-ok')
    expect(
      h.portFetches.some(
        (entry) =>
          entry.port === 8787 && entry.url === 'http://cf.test/do-direct',
      ),
    ).toBe(true)
  })

  test('resolves CLOUDFLARE_MANAGED_IMAGE in HermitboxControl and rejects missing API key with 401', async () => {
    const controlDb = new Database(':memory:')
    const probe = createContainerHarness('__images__', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    const workerHarness = createContainerHarness('sbx-do-ctrl', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })

    const makeControl = (apiKey: string) =>
      new HermitboxControl(
        {
          id: { toString: () => 'control' },
          exports: {},
          storage: {
            sql: {
              exec: (query: string, ...args: unknown[]) => {
                const norm = query.trimStart().toUpperCase()
                const stmt = controlDb.query(query)
                let rows: unknown[] = []
                if (
                  norm.startsWith('SELECT') ||
                  norm.startsWith('PRAGMA') ||
                  norm.startsWith('WITH')
                ) {
                  rows = stmt.all(...(args as never[]))
                } else {
                  stmt.run(...(args as never[]))
                }
                return { toArray: () => rows }
              },
            },
            setAlarm: async () => undefined,
            deleteAlarm: async () => undefined,
          },
          waitUntil: () => undefined,
        },
        {
          HERMITBOX_API_KEY: apiKey,
          HERMITBOX_TOKEN_SECRET: TOKEN_SECRET,
          HERMITBOX_SCHEDULING_POLICY: 'durable_object',
          HERMITBOX_CONTAINER: {
            idFromName: (name: string) => name,
            get: (name: string) =>
              name === '__images__' ? probe.instance : workerHarness.instance,
          },
        },
      )

    const unconfigured = makeControl('')
    const denied = await unconfigured.fetch(
      new Request('https://cf.test/v1/project', {
        headers: { Authorization: 'Bearer ' },
      }),
    )
    expect(denied.status).toBe(StatusCodes.UNAUTHORIZED)

    const control = makeControl(API_KEY)
    const created = await control.fetch(
      new Request('https://cf.test/v1/sandboxes', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          entrypoint: ['sleep', '60'],
        }),
      }),
    )
    expect(created.status).toBe(StatusCodes.CREATED)
    expect(workerHarness.startConfigs[0]?.image).toBe(CLOUDFLARE_MANAGED_IMAGE)
  })

  test('reads DirectoryBackupGateway from ctx.exports when env binding is absent', async () => {
    let gatewayLookups = 0
    const bucketWrites = new Map<string, Uint8Array>()
    const h = createContainerHarness('sbx-gateway-exports', {
      onGatewayLookup: () => {
        gatewayLookups += 1
        return () => ({
          createUpload: async () => 'upload-1',
          completeUpload: async () => 0,
          abortUpload: async () => undefined,
          deleteObject: async () => undefined,
        })
      },
      envOverrides: {
        HERMITBOX_SCHEDULING_POLICY: 'durable_object',
        SNAPSHOTS: {
          put: async (key: string, value: Uint8Array) => {
            bucketWrites.set(key, value)
          },
          get: async () => null,
          delete: async () => undefined,
        },
      },
    })

    const snap = await h.instance.snapshotData(h.id)
    expect(gatewayLookups).toBeGreaterThan(0)
    expect(bucketWrites.has(`snapshots/${snap.id}.tar.gz`)).toBe(true)
  })

  const sleepyConfig: CloudflareContainerBootConfig = {
    image: CLOUDFLARE_MANAGED_IMAGE,
    imageKey: 'default',
    instanceType: 'lite',
    workdir: '/data',
    entrypoint: ['sleep', '300'],
    egress: {
      enableInternet: true,
      interceptHttps: false,
      hostFirewall: false,
    },
  }

  test('sleep kills a workload that ignores SIGTERM and keeps /data for wake', async () => {
    const h = createContainerHarness('sbx-sleep-sigterm', {
      ignoreSigterm: true,
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    ;(h.instance as unknown as { stopGraceMs: number }).stopGraceMs = 1
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)

    await h.instance.sleepInstance(1)
    expect(h.isRunning()).toBe(false)
    expect((await h.instance.readRecord())?.state).toBe('sleeping')
    const archives = [...h.r2.keys()]
    expect(archives).toHaveLength(1)
    expect(archives[0]).toMatch(/^snapshots\/.+\.tar\.gz$/)

    const woke = await h.instance.wakeInstance(1)
    expect(woke.state).toBe('running')
    expect(h.startConfigs).toHaveLength(2)
    expect(h.startConfigs[1]?.entrypoint).toContain(RESTORE_READY_MARKER)
    expect(
      h.execCommands.some((command) =>
        command.includes('hermitbox-restore-tar'),
      ),
    ).toBe(true)
    expect(h.r2.size).toBe(0)
  })

  test('a sleep whose R2 save fails keeps the container and /data for a retry', async () => {
    const h = createContainerHarness('sbx-sleep-r2-down', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)

    h.r2Control.failPuts = true
    await expect(h.instance.sleepInstance(1)).rejects.toMatchObject({
      code: 'backend_failed',
      missing: 'SNAPSHOTS',
    })
    expect(h.isRunning()).toBe(true)
    expect((await h.instance.readRecord())?.state).toBe('running')
    expect(h.r2.size).toBe(0)
    expect(h.data()).toBe('flushed on SIGTERM')

    h.r2Control.failPuts = false
    await h.instance.sleepInstance(1)
    expect(h.isRunning()).toBe(false)
    expect((await h.instance.readRecord())?.state).toBe('sleeping')
    expect(h.r2.size).toBe(1)
    expect((await h.instance.wakeInstance(1)).state).toBe('running')
    expect(h.startConfigs).toHaveLength(2)
    expect(h.data()).toBe('flushed on SIGTERM')
    expect(h.r2.size).toBe(0)
  })

  test('an idle of a day asks the runtime for at most six hours', async () => {
    const h = createContainerHarness('sbx-idle-day', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, {
      ...sleepyConfig,
      idleSeconds: 86_400,
    })
    expect(h.instance.sleepAfter).toBe('86400s')
    expect(h.inactivityTimeouts).toEqual([6 * 3_600_000])
  })

  test('commands get the sandbox env, secrets and the intercept CA', async () => {
    const intercepted: string[] = []
    const h = createContainerHarness('sbx-exec-env', {
      onInterceptOutboundHttp: (host) => intercepted.push(host),
      onGatewayLookup: () => () => ({}),
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, {
      ...sleepyConfig,
      env: { NPM_CONFIG_CACHE: '/data/npm' },
      secrets: { TOKEN: 'kept' },
      egress: {
        enableInternet: false,
        allowedHosts: ['registry.npmjs.org'],
        interceptHttps: true,
        hostFirewall: true,
      },
    })
    expect(h.startConfigs[0]?.entrypoint).toContain(INTERCEPT_CA_PATH)
    // The backup host is taken before the egress catch-all, which takes all.
    expect(intercepted.indexOf('backups.sandbox.internal')).toBe(0)
    expect(intercepted).toContain('*')
    await h.instance.runExec({ command: ['npm', 'ci'], env: { CI: '1' } })
    expect(h.execEnvs.at(-1)).toEqual({
      NODE_EXTRA_CA_CERTS: INTERCEPT_CA_PATH,
      PIP_CERT: INTERCEPT_CA_PATH,
      REQUESTS_CA_BUNDLE: INTERCEPT_CA_PATH,
      NPM_CONFIG_CACHE: '/data/npm',
      TOKEN: 'kept',
      CI: '1',
    })
  })

  test('sleep saves what the workload writes on SIGTERM', async () => {
    const h = createContainerHarness('sbx-sleep-flush', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)
    expect(h.startConfigs[0]?.entrypoint).toContain(SLEEP_MARKERS.requested)

    await h.instance.sleepInstance(1)
    expect(h.isRunning()).toBe(false)
    const [archive] = [...h.r2.values()]
    expect(new TextDecoder().decode(archive)).toBe('tar of flushed on SIGTERM')
  })

  test('stop destroys a PID 1 that ignores SIGTERM', async () => {
    const h = createContainerHarness('sbx-stop-sigterm', {
      ignoreSigterm: true,
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    ;(h.instance as unknown as { stopGraceMs: number }).stopGraceMs = 1
    await h.instance.startWithGeneration(h.id, 1, {
      ...sleepyConfig,
      entrypoint: undefined,
    })
    await h.instance.signalInstance('SIGTERM', 1)
    expect(h.isRunning()).toBe(false)
    expect((await h.instance.readRecord())?.state).toBe('stopped')
  })

  test('sleep of a sandbox on its image command refuses, naming the entrypoint', async () => {
    const h = createContainerHarness('sbx-sleep-image-cmd', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, {
      ...sleepyConfig,
      entrypoint: undefined,
    })
    await expect(h.instance.sleepInstance(1)).rejects.toMatchObject({
      code: 'unsupported_capability',
      missing: 'entrypoint',
    })
    expect(h.isRunning()).toBe(true)
  })

  test('wake on a running sandbox answers its state without a second start', async () => {
    const h = createContainerHarness('sbx-wake-running', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)
    const woke = await h.instance.wakeInstance(1)
    expect(woke.state).toBe('running')
    expect(h.startConfigs).toHaveLength(1)
  })

  test('sleep without an R2 bucket refuses and leaves the sandbox running', async () => {
    const h = createContainerHarness('sbx-sleep-no-r2', {
      envOverrides: {
        HERMITBOX_SCHEDULING_POLICY: 'durable_object',
        SNAPSHOTS: undefined,
      },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)
    await expect(h.instance.sleepInstance(1)).rejects.toMatchObject({
      code: 'unsupported_capability',
      missing: 'SNAPSHOTS',
    })
    expect(h.isRunning()).toBe(true)
    expect((await h.instance.readRecord())?.state).toBe('running')
  })

  test('a wake after a failed sleep runs the workload again on the same disk', async () => {
    const h = createContainerHarness('sbx-sleep-r2-wake', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)

    h.r2Control.failPuts = true
    await expect(h.instance.sleepInstance(1)).rejects.toMatchObject({
      code: 'backend_failed',
    })
    h.r2Control.failPuts = false
    const woke = await h.instance.wakeInstance(1)
    expect(woke.state).toBe('running')
    expect(h.resumes()).toBe(1)
    expect(h.startConfigs).toHaveLength(1)
    expect(h.isRunning()).toBe(true)
    expect(h.data()).toBe('flushed on SIGTERM')

    await h.instance.wakeInstance(1)
    expect(h.resumes()).toBe(1)
    await h.instance.sleepInstance(1)
    expect(h.isRunning()).toBe(false)
    expect(h.r2.size).toBe(1)
  })

  test('traffic to a port of a sandbox a failed sleep holds runs its workload again', async () => {
    const h = createContainerHarness('sbx-sleep-r2-port', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, {
      ...sleepyConfig,
      ports: [3000],
      publicPorts: [3000],
    })
    h.r2Control.failPuts = true
    await expect(h.instance.sleepInstance(1)).rejects.toMatchObject({
      code: 'backend_failed',
    })
    const res = await h.instance.forwardPort(
      3000,
      new Request('https://cf.test/after-failed-sleep'),
    )
    expect(res.status).toBe(StatusCodes.OK)
    expect(h.resumes()).toBe(1)
    expect(h.startConfigs).toHaveLength(1)
    h.r2Control.failPuts = false
    await h.instance.sleepInstance(1)
    expect(h.isRunning()).toBe(false)
    expect(h.r2.size).toBe(1)
  })

  test('an inactivity sleep whose archive fails keeps the container and retries', async () => {
    const h = createContainerHarness('sbx-idle-r2-down', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)

    h.r2Control.failPuts = true
    await h.instance.onActivityExpired()
    expect(h.isRunning()).toBe(true)
    expect((await h.instance.readRecord())?.state).toBe('running')
    expect(h.r2.size).toBe(0)

    h.r2Control.failPuts = false

    await h.instance.onActivityExpired()
    expect(h.isRunning()).toBe(false)
    expect((await h.instance.readRecord())?.state).toBe('sleeping')
    await h.instance.wakeInstance(1)
    expect(h.data()).toBe('flushed on SIGTERM')
  })

  test('a sleep whose archive fails answers the caller with a bad gateway', async () => {
    const h = createContainerHarness('sbx-sleep-r2-http', {
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    const { callControl } = createControlWithContainer(h)
    const created = await callControl('POST', '/v1/sandboxes', {
      image: 'node',
      entrypoint: ['sleep', '300'],
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id: sandboxId } = (await created.json()) as { id: string }

    h.r2Control.failPuts = true
    const failed = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/sleep`,
      {},
    )
    expect(failed.status).toBe(StatusCodes.BAD_GATEWAY)
    const body = (await failed.json()) as {
      error: { code: string; details?: { missing?: string } }
    }
    expect(body.error.code).toBe('backend_failed')
    expect(body.error.details?.missing).toBe('SNAPSHOTS')
    expect(h.isRunning()).toBe(true)

    h.r2Control.failPuts = false
    const retried = await callControl(
      'POST',
      `/v1/sandboxes/${sandboxId}/sleep`,
      {},
    )
    expect(retried.status).toBe(StatusCodes.OK)
    expect(h.isRunning()).toBe(false)
  })

  test('snapshots an image without sandbox-shim through tar', async () => {
    const h = createContainerHarness('sbx-no-shim', {
      shim: false,
      onGatewayLookup: () => () => ({
        createUpload: async () => 'upload-1',
        completeUpload: async () => 0,
        abortUpload: async () => undefined,
        deleteObject: async () => undefined,
      }),
      envOverrides: { HERMITBOX_SCHEDULING_POLICY: 'durable_object' },
    })
    await h.instance.startWithGeneration(h.id, 1, sleepyConfig)
    const snap = await h.instance.snapshotData(h.id)
    expect(h.r2.has(`snapshots/${snap.id}.tar.gz`)).toBe(true)
    expect(
      h.execCommands.some((command) => command[0] === SANDBOX_SHIM_PATH),
    ).toBe(false)
  })

  test('deploy/platforms/cloudflare/generated/worker.mjs matches bundle output', async () => {
    const rendered = await renderCloudflareWorkerBundle()
    const committed = readFileSync(WORKER_BUNDLE_PATH, 'utf8')
    expect(committed).toBe(rendered)
  })
})
