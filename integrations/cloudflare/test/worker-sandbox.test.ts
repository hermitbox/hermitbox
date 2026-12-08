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
import type {
  ContainerExecRequest,
  ContainerExecResult,
  ContainerSignal,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import {
  CloudflareContainerBackend,
  type CloudflareContainerBootConfig,
  type CloudflareContainerHost,
  type ControlStore,
  handleControlRequest,
  type StoredSandbox,
  type StoredSnapshot,
} from '../src/index.ts'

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

type HermitboxContainerInstance = {
  sleepAfter: string | number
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

const API_KEY = 'hbx-worker-test-key'
const TOKEN_SECRET = 'hbx-worker-token-secret'

function createContainerHarness(
  id = 'sbx-worker-1',
  options?: { images?: Record<string, string> },
) {
  const db = new Database(':memory:')
  const kvStore = new Map<string, unknown>()
  const doStore = new Map<string, unknown>()
  const startConfigs: Array<Record<string, unknown>> = []
  const proxyProps: Array<Record<string, unknown>> = []
  const signals: number[] = []
  const inactivityTimeouts: number[] = []
  const portFetches: Array<{ port: number; url: string }> = []
  const execCommands: string[][] = []
  let currentAlarm: number | null = null
  let running = false
  let resolveMonitor: (() => void) | undefined
  let monitorPromise: Promise<void> = new Promise((resolve) => {
    resolveMonitor = resolve
  })

  const sql = {
    exec: (query: string, ...args: unknown[]) => {
      const normalized = query.trimStart().toUpperCase()
      const stmt = db.query(query)
      const rows =
        normalized.startsWith('SELECT') ||
        normalized.startsWith('PRAGMA') ||
        normalized.startsWith('WITH')
          ? stmt.all(...(args as never[]))
          : (stmt.run(...(args as never[])), [] as unknown[])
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
      startConfigs.push(cfg)
      running = true
      monitorPromise = new Promise<void>((resolve) => {
        resolveMonitor = resolve
      })
    },
    monitor: () => monitorPromise,
    signal: (sig: number) => {
      signals.push(sig)
      running = false
      resolveMonitor?.()
    },
    destroy: async () => {
      running = false
      resolveMonitor?.()
    },
    setInactivityTimeout: async (ms: number) => {
      inactivityTimeouts.push(ms)
    },
    interceptOutboundHttp: async () => undefined,
    interceptOutboundHttps: async () => undefined,
    interceptAllOutboundHttp: async () => undefined,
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
    exec: async (command: string[]) => {
      execCommands.push(command)
      return {
        output: async () => ({
          exitCode: 0,
          stdout: new Uint8Array(),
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
    isRunning: () => running,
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
})
