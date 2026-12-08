// SPDX-License-Identifier: AGPL-3.0-only
/**
 * End-to-end verification for the `examples/push` Cloudflare Containers preset
 * (`src/backend.ts`, `src/worker-cloudflare.ts`, `wrangler.cloudflare.jsonc`)
 * over real `HermitboxControl` and `HermitboxContainer` Durable Objects backed
 * by SQLite, an in-memory R2 bucket, and per-sandbox ephemeral `/data` trees:
 *
 * - URL and host routing (`originOf`, `upstreamUrl`, `allowedHosts`)
 * - Derived internal credentials without `HERMITBOX_API_KEY`
 * - Wrangler Durable Object app push -> port forwarding -> R2 idle stop/start
 * - Push v2 forking a stopped v1 preview with `node_modules` preserved
 * - Pooled visitor copy, per-visitor stop/start state, and "pass on this moment"
 * - Refusal of unsupported images when not baked into the preview image
 */

import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, mock, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import {
  type BackendEnv,
  createClient,
  deriveInternalCredentials,
  hasLocalCloudflare,
  INTERNAL_HOST,
  INTERNAL_ORIGIN,
  sandboxFetch,
} from '../src/backend.ts'
import { inferPushed } from '../src/infer.ts'
import { DEFAULT_LIMITS } from '../src/limits.ts'
import {
  allowedHosts,
  copyFrom,
  firstPreview,
  nextPreview,
  originOf,
  snapshotOf,
} from '../src/preview.ts'
import type { RemoteEnv } from '../src/remote.ts'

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

const proxyPath = ['..', 'src', 'proxy.ts'].join('/')
const workerCfPath = ['..', 'src', 'worker-cloudflare.ts'].join('/')
const { forward, upstreamUrl } = (await import(proxyPath)) as {
  forward: (
    request: Request,
    env: RemoteEnv,
    ctx: ExecutionContext,
    origin: string,
    sandbox: string,
  ) => Promise<Response | undefined>
  upstreamUrl: (origin: string, pathname: string, search: string) => URL
}
const { HermitboxControl, HermitboxContainer } = (await import(
  workerCfPath
)) as {
  HermitboxControl: new (
    ctx: unknown,
    env: Record<string, unknown>,
  ) => {
    fetch(request: Request): Promise<Response>
  }
  HermitboxContainer: new (
    ctx: unknown,
    env: Record<string, unknown>,
  ) => {
    fetch(request: Request): Promise<Response>
    forwardPort(port: number, request: Request): Promise<Response>
  }
}

const tempRoots: string[] = []
afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

const mapFrom = (entries: Record<string, string>) =>
  new Map(
    Object.entries(entries).map(([path, body]) => [
      path,
      new TextEncoder().encode(body),
    ]),
  )

function createPushCloudflareHarness(options?: { turnstileSecret?: string }) {
  const controlDb = new Database(':memory:')
  const r2Objects = new Map<string, Uint8Array>()
  const containers = new Map<
    string,
    {
      instance: InstanceType<typeof HermitboxContainer>
      dataDir: () => string
      resetDisk: () => void
    }
  >()
  let controlInstance: InstanceType<typeof HermitboxControl> | undefined

  const bucket = {
    put: async (
      key: string,
      value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
    ) => {
      if (value instanceof Uint8Array) {
        r2Objects.set(key, new Uint8Array(value))
      } else if (value instanceof ArrayBuffer) {
        r2Objects.set(key, new Uint8Array(value))
      } else {
        r2Objects.set(
          key,
          new Uint8Array(await new Response(value).arrayBuffer()),
        )
      }
    },
    get: async (key: string) => {
      const bytes = r2Objects.get(key)
      if (!bytes) return null
      return {
        body: new Blob([new Uint8Array(bytes)]).stream(),
        arrayBuffer: async () =>
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ),
      }
    },
    delete: async (key: string) => {
      r2Objects.delete(key)
    },
  }

  const sqlFor = (db: Database) => ({
    exec: (query: string, ...args: unknown[]) => {
      const normalized = query.trimStart().toUpperCase()
      if (
        args.length === 0 &&
        !normalized.startsWith('SELECT') &&
        !normalized.startsWith('PRAGMA') &&
        !normalized.startsWith('WITH')
      ) {
        db.exec(query)
        return {
          toArray: () => [],
          [Symbol.iterator]: () => [][Symbol.iterator](),
        }
      }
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
  })

  const makeContainer = (id: string) => {
    const db = new Database(':memory:')
    const sandboxRoot = mkdtempSync(join(tmpdir(), 'push-cf-preset-'))
    tempRoots.push(sandboxRoot)

    let bootEpoch = 0
    let running = false
    let activeEnv: Record<string, string> = {}
    let dataDir = join(sandboxRoot, 'boot-0', 'data')
    let markerDir = join(sandboxRoot, 'boot-0', 'tmp')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(markerDir, { recursive: true })

    const resetDisk = () => {
      bootEpoch += 1
      dataDir = join(sandboxRoot, `boot-${bootEpoch}`, 'data')
      markerDir = join(sandboxRoot, `boot-${bootEpoch}`, 'tmp')
      mkdirSync(dataDir, { recursive: true })
      mkdirSync(markerDir, { recursive: true })
    }

    const rewriteArg = (value: string) =>
      value
        .replaceAll(
          '/tmp/.hermitbox-restored',
          join(markerDir, '.hermitbox-restored'),
        )
        .replaceAll('/data', dataDir)

    const runShell = async (
      command: string[],
      execOpts?: {
        cwd?: string
        env?: Record<string, string>
        stdin?: ReadableStream<Uint8Array> | 'pipe'
      },
    ) => {
      const tag = command[3]
      if (command[0] === '/usr/local/bin/sandbox-shim') {
        return {
          stdin: null,
          stdout: null,
          stderr: null,
          output: async () => ({
            exitCode: 127,
            stdout: new Uint8Array(),
            stderr: new TextEncoder().encode('sandbox-shim: not installed'),
          }),
          monitor: async () => undefined,
          kill: async () => undefined,
        }
      }
      const rewrittenCmd = command.map((part, idx) => {
        if (idx === 0 || idx === 1) return part
        return rewriteArg(part)
      })
      const cwd = execOpts?.cwd ? rewriteArg(execOpts.cwd) : dataDir
      mkdirSync(cwd, { recursive: true })

      let stdinBytes: Uint8Array | undefined
      if (execOpts?.stdin && typeof execOpts.stdin !== 'string') {
        stdinBytes = new Uint8Array(
          await new Response(execOpts.stdin).arrayBuffer(),
        )
      }

      if (
        tag === 'hermitbox-state-backup' ||
        tag === 'hermitbox-snapshot-tar'
      ) {
        const res = Bun.spawnSync(['tar', '-czf', '-', '-C', dataDir, '.'], {
          stderr: 'pipe',
        })
        return {
          stdin: null,
          stdout: null,
          stderr: null,
          output: async () => ({
            exitCode: res.exitCode,
            stdout: new Uint8Array(res.stdout),
            stderr: new Uint8Array(res.stderr),
          }),
          monitor: async () => undefined,
          kill: async () => undefined,
        }
      }
      if (
        tag === 'hermitbox-state-restore' ||
        tag === 'hermitbox-restore-tar'
      ) {
        mkdirSync(dataDir, { recursive: true })
        const res = Bun.spawnSync(['tar', '-xzf', '-', '-C', dataDir], {
          stdin: stdinBytes ?? new Uint8Array(),
          stderr: 'pipe',
        })
        return {
          stdin: null,
          stdout: null,
          stderr: null,
          output: async () => ({
            exitCode: res.exitCode,
            stdout: new Uint8Array(res.stdout),
            stderr: new Uint8Array(res.stderr),
          }),
          monitor: async () => undefined,
          kill: async () => undefined,
        }
      }

      const proc = Bun.spawnSync(rewrittenCmd, {
        cwd,
        env: { ...process.env, ...activeEnv, ...(execOpts?.env ?? {}) },
        stdin: stdinBytes,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return {
        stdin: null,
        stdout: null,
        stderr: null,
        output: async () => ({
          exitCode: proc.exitCode,
          stdout: new Uint8Array(proc.stdout),
          stderr: new Uint8Array(proc.stderr),
        }),
        monitor: async () => undefined,
        kill: async () => undefined,
      }
    }

    const nativeContainer = {
      get running() {
        return running
      },
      start: (cfg: Record<string, unknown>) => {
        resetDisk()
        activeEnv = { ...((cfg.env as Record<string, string>) ?? {}) }
        running = true
      },
      monitor: () => Promise.resolve(),
      signal: () => {
        running = false
        resetDisk()
      },
      destroy: async () => {
        running = false
        rmSync(sandboxRoot, { recursive: true, force: true })
      },
      setInactivityTimeout: async () => undefined,
      interceptOutboundHttp: async () => undefined,
      interceptOutboundHttps: async () => undefined,
      interceptAllOutboundHttp: async () => undefined,
      getTcpPort: (port: number) => ({
        fetch: async (urlOrReq: string | Request) => {
          const reqUrl = new URL(
            typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url,
          )
          const builtPath = join(dataDir, '.push', 'built')
          const built = existsSync(builtPath)
            ? readFileSync(builtPath, 'utf8').trim()
            : ''
          const startSh = join(dataDir, '.push', 'start.sh')
          if (
            !running ||
            built !== activeEnv.PUSH_BUILD ||
            !existsSync(startSh)
          ) {
            throw new Error(`Port ${port} is not listening yet`)
          }
          // Simulates the running app inside /data/repo persisting DO SQLite state
          const version = existsSync(join(dataDir, 'repo', 'src', 'index.ts'))
            ? readFileSync(join(dataDir, 'repo', 'src', 'index.ts'), 'utf8')
            : ''
          const stateFile = join(dataDir, 'repo', '.counter')
          let count = existsSync(stateFile)
            ? Number(readFileSync(stateFile, 'utf8'))
            : 0
          if (reqUrl.pathname === '/increment') {
            count += 1
            writeFileSync(stateFile, String(count))
          }
          const keepMarker = existsSync(
            join(dataDir, 'repo', 'node_modules', '.kept'),
          )
            ? readFileSync(
                join(dataDir, 'repo', 'node_modules', '.kept'),
                'utf8',
              ).trim()
            : 'clean'
          return Object.assign(
            Response.json({
              port,
              path: reqUrl.pathname,
              query: reqUrl.search,
              count,
              keepMarker,
              banner: version.includes('v2-banner') ? 'v2' : 'v1',
            }),
            { webSocket: null },
          )
        },
      }),
      exec: runShell,
    }

    const doStore = new Map<string, unknown>()
    const ctx = {
      id: { toString: () => id },
      exports: { ContainerProxy: () => ({}) },
      storage: {
        sql: sqlFor(db),
        kv: {
          get: (k: string) => doStore.get(k),
          put: (k: string, v: unknown) => {
            doStore.set(k, v)
          },
          delete: (k: string) => doStore.delete(k),
        },
        get: async (k: string) => doStore.get(k),
        put: async (k: string, v: unknown) => {
          doStore.set(k, v)
        },
        getAlarm: async () => null,
        setAlarm: async () => undefined,
        deleteAlarm: async () => undefined,
        sync: async () => undefined,
      },
      container: nativeContainer,
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
      waitUntil: () => undefined,
    }

    const instance = new HermitboxContainer(ctx, envRecord)
    return {
      instance,
      dataDir: () => dataDir,
      resetDisk,
    }
  }

  const getContainer = (name: string) => {
    let found = containers.get(name)
    if (!found) {
      found = makeContainer(name)
      containers.set(name, found)
    }
    return found
  }

  const containerNs = {
    idFromName: (name: string) => name,
    get: (name: string) => getContainer(String(name)).instance,
  }

  const controlNs = {
    idFromName: (name: string) => name,
    get: (_id: unknown) => {
      controlInstance ??= new HermitboxControl(
        {
          id: { toString: () => 'control' },
          exports: {},
          storage: {
            sql: sqlFor(controlDb),
            setAlarm: async () => undefined,
            deleteAlarm: async () => undefined,
          },
          waitUntil: () => undefined,
        },
        envRecord,
      )
      return controlInstance
    },
  }

  const envRecord: Record<string, unknown> = {
    TURNSTILE_SECRET: options?.turnstileSecret ?? 'test-turnstile-secret-value',
    HERMITBOX_PROJECT: 'push',
    HERMITBOX_SCHEDULING_POLICY: 'durable_object',
    HERMITBOX_CONTAINER_IMAGES: JSON.stringify({ preview: 'push-preview:v1' }),
    HERMITBOX_CONTROL: controlNs,
    HERMITBOX_CONTAINER: containerNs,
    SNAPSHOTS: bucket,
  }

  const env = envRecord as unknown as RemoteEnv
  return { env, r2Objects, getContainer }
}

describe('examples/push Cloudflare Containers preset', () => {
  test('originOf, upstreamUrl, allowedHosts, and credential derivation handle Cloudflare and Linux presets', async () => {
    const linuxBox = {
      endpoints: async () => [
        { hostname: 'sbx.edge.example', publicPort: 443 },
      ],
    } as unknown as Parameters<typeof originOf>[0]
    expect(await originOf(linuxBox)).toBe('https://sbx.edge.example')

    const customPortBox = {
      endpoints: async () => [{ hostname: 'local.example', publicPort: 8080 }],
    } as unknown as Parameters<typeof originOf>[0]
    expect(await originOf(customPortBox)).toBe('http://local.example:8080')

    const cfBox = {
      endpoints: async () => [
        {
          host: 'https://hermitbox.internal/_ports/sbx-1/8787/',
          hostname: INTERNAL_HOST,
          publicPort: 443,
        },
      ],
    } as unknown as Parameters<typeof originOf>[0]
    expect(await originOf(cfBox)).toBe(`${INTERNAL_ORIGIN}/_ports/sbx-1/8787`)

    expect(
      upstreamUrl('https://sbx.edge.example', '/items', '?q=1').toString(),
    ).toBe('https://sbx.edge.example/items?q=1')
    expect(
      upstreamUrl(
        `${INTERNAL_ORIGIN}/_ports/sbx-1/8787`,
        '/count',
        '?step=2',
      ).toString(),
    ).toBe(`${INTERNAL_ORIGIN}/_ports/sbx-1/8787/count?step=2`)
    expect(
      upstreamUrl(`${INTERNAL_ORIGIN}/_ports/sbx-1/8787`, '/', '').toString(),
    ).toBe(`${INTERNAL_ORIGIN}/_ports/sbx-1/8787/`)

    expect(allowedHosts({ PUSH_EDGE_DOMAIN: 'edge.example' })).toBe(
      '.edge.example',
    )
    expect(
      allowedHosts({ HERMITBOX_API_URL: 'https://5-222-93-248.sslip.io' }),
    ).toBe('.5-222-93-248.sslip.io')
    expect(allowedHosts({})).toBe(INTERNAL_HOST)

    const derived = await deriveInternalCredentials({
      TURNSTILE_SECRET: 'turnstile-raw-secret',
    })
    expect(derived.apiKey).not.toBe('turnstile-raw-secret')
    expect(derived.tokenSecret).not.toBe('turnstile-raw-secret')
    expect(derived.apiKey).not.toBe(derived.tokenSecret)

    const explicit = await deriveInternalCredentials({
      HERMITBOX_API_KEY: 'explicit-api-key',
    })
    expect(explicit).toEqual({
      apiKey: 'explicit-api-key',
      tokenSecret: 'explicit-api-key',
    })

    await expect(deriveInternalCredentials({})).rejects.toThrow(
      /HERMITBOX_API_KEY|TURNSTILE_SECRET/,
    )

    const dummyNs = {} as BackendEnv['HERMITBOX_CONTROL']
    const dummyContainerNs = {} as BackendEnv['HERMITBOX_CONTAINER']
    expect(
      hasLocalCloudflare({
        HERMITBOX_CONTROL: dummyNs,
        HERMITBOX_CONTAINER: dummyContainerNs,
      }),
    ).toBe(true)
    expect(
      hasLocalCloudflare({
        HERMITBOX_API_URL: 'https://linux.example',
        HERMITBOX_CONTROL: dummyNs,
        HERMITBOX_CONTAINER: dummyContainerNs,
      }),
    ).toBe(false)
  })

  test('runs Wrangler DO preview, R2 idle stop/wake, stopped v2 fork, visitor copy, moment, and image refusal', async () => {
    const harness = createPushCloudflareHarness()
    const hb = createClient(harness.env)
    const fetcher = sandboxFetch(harness.env)
    const ctx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext

    const projectV1 = mapFrom({
      'wrangler.toml': [
        'name = "counter-do"',
        'main = "src/index.ts"',
        'compatibility_date = "2026-11-01"',
        '[[durable_objects.bindings]]',
        'name = "COUNTER"',
        'class_name = "Counter"',
        '[[migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["Counter"]',
      ].join('\n'),
      'package.json': JSON.stringify({
        scripts: { dev: 'wrangler dev' },
        devDependencies: { wrangler: '4.169.0' },
      }),
      'src/index.ts': 'export class Counter {} // v1-banner\n',
    })

    const planV1 = await inferPushed(projectV1)
    expect(planV1.stack).toBe('wrangler')
    expect(planV1.port).toBe(8787)
    // Run a lightweight install inside the temp shell while keeping the
    // inferred wrangler command structure untouched in `planV1`.
    const testPlanV1 = {
      ...planV1,
      install:
        'mkdir -p /data/repo/node_modules && echo kept-from-v1 > /data/repo/node_modules/.kept',
    }

    const v1Logs: string[] = []
    const builtV1 = await firstPreview(
      hb,
      'quiet-otter-4821',
      'commit-v1',
      testPlanV1,
      projectV1,
      DEFAULT_LIMITS,
      allowedHosts(harness.env),
      (line) => v1Logs.push(line),
      async () => undefined,
      fetcher,
    )
    expect(builtV1.origin).toBe(
      `${INTERNAL_ORIGIN}/_ports/${builtV1.sandbox}/8787`,
    )

    const incRes = await forward(
      new Request('https://quiet-otter-4821-v1.push.example/increment?n=1'),
      harness.env,
      ctx,
      builtV1.origin,
      builtV1.sandbox,
    )
    expect(incRes?.status).toBe(StatusCodes.OK)
    expect(await incRes?.json()).toMatchObject({
      port: 8787,
      path: '/increment',
      query: '?n=1',
      count: 1,
      banner: 'v1',
      keepMarker: 'kept-from-v1',
    })

    // Idle stop clears the local ephemeral disk after persisting `/data` to R2.
    const boxV1 = await hb.sandbox(builtV1.sandbox, { wake: false })
    await boxV1.stop()
    expect(
      [...harness.r2Objects.keys()].some((k) =>
        k.startsWith('snapshots/state/'),
      ),
    ).toBe(true)

    const directStopped = await fetcher(builtV1.origin)
    expect(directStopped.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)

    // Starting restored preview brings back `/data/repo/.counter` from R2.
    await boxV1.start()
    const afterWake = await forward(
      new Request('https://quiet-otter-4821-v1.push.example/read'),
      harness.env,
      ctx,
      builtV1.origin,
      builtV1.sandbox,
    )
    expect(afterWake?.status).toBe(StatusCodes.OK)
    expect(await afterWake?.json()).toMatchObject({
      path: '/read',
      count: 1,
      banner: 'v1',
      keepMarker: 'kept-from-v1',
    })

    // Push v2 while v1 is stopped: snapshots stopped v1 via R2 backup & preserves node_modules.
    await boxV1.stop()
    const projectV2 = mapFrom({
      'wrangler.toml': new TextDecoder().decode(projectV1.get('wrangler.toml')),
      'package.json': new TextDecoder().decode(projectV1.get('package.json')),
      'src/index.ts': 'export class Counter {} // v2-banner\n',
    })
    const testPlanV2 = {
      ...(await inferPushed(projectV2)),
      install: 'true',
    }
    const builtV2 = await nextPreview(
      hb,
      'quiet-otter-4821',
      'commit-v2',
      builtV1.sandbox,
      testPlanV2,
      projectV2,
      DEFAULT_LIMITS,
      allowedHosts(harness.env),
      () => undefined,
      async () => undefined,
      fetcher,
    )
    const v2Res = await forward(
      new Request('https://quiet-otter-4821-v2.push.example/'),
      harness.env,
      ctx,
      builtV2.origin,
      builtV2.sandbox,
    )
    expect(v2Res?.status).toBe(StatusCodes.OK)
    expect(await v2Res?.json()).toMatchObject({
      banner: 'v2',
      keepMarker: 'kept-from-v1',
    })

    // Visitor copy pooled stopped -> started -> isolated counter -> stop/start -> moment fork.
    const versionSnap = await snapshotOf(hb, builtV2.sandbox)
    const pooled = await copyFrom(
      hb,
      versionSnap,
      'quiet-otter-4821',
      'commit-v2',
      { port: testPlanV2.port, environment: testPlanV2.environment },
      DEFAULT_LIMITS,
      allowedHosts(harness.env),
      false,
    )
    expect(pooled.state).toBe('stopped')
    await pooled.start()
    const copyOrigin = await originOf(pooled)

    const visitorInc = await forward(
      new Request('https://quiet-otter-4821.push.example/increment'),
      harness.env,
      ctx,
      copyOrigin,
      pooled.id,
    )
    expect(await visitorInc?.json()).toMatchObject({ count: 1 })

    // Shared preview v2 stays untouched at count 0.
    const sharedCheck = await forward(
      new Request('https://quiet-otter-4821.push.example/'),
      harness.env,
      ctx,
      builtV2.origin,
      builtV2.sandbox,
    )
    expect(await sharedCheck?.json()).toMatchObject({ count: 0 })

    // Stop and restart visitor copy; visitor data stays at count 1.
    await pooled.stop()
    await pooled.start()
    const afterCopyWake = await forward(
      new Request('https://quiet-otter-4821.push.example/'),
      harness.env,
      ctx,
      copyOrigin,
      pooled.id,
    )
    expect(await afterCopyWake?.json()).toMatchObject({ count: 1 })

    // Pass on this moment snapshots visitor 1's copy cleanly for visitor 2.
    const momentSnap = await snapshotOf(hb, pooled.id)
    const visitor2 = await copyFrom(
      hb,
      momentSnap,
      'quiet-otter-4821',
      'commit-v2',
      { port: testPlanV2.port, environment: testPlanV2.environment },
      DEFAULT_LIMITS,
      allowedHosts(harness.env),
      true,
    )
    const v2CopyOrigin = await originOf(visitor2)
    const momentCheck = await forward(
      new Request('https://quiet-otter-4821.push.example/'),
      harness.env,
      ctx,
      v2CopyOrigin,
      visitor2.id,
    )
    expect(await momentCheck?.json()).toMatchObject({ count: 1, banner: 'v2' })

    // Unsupported image (Go repository) is refused explicitly rather than downgraded.
    const goPlan = await inferPushed(
      mapFrom({
        'go.mod': 'module example.com/app\ngo 1.24\n',
        'main.go': 'package main\nfunc main() {}\n',
      }),
    )
    expect(goPlan.stack).toBe('go')
    await expect(
      firstPreview(
        hb,
        'go-remote',
        'commit-go',
        goPlan,
        mapFrom({ 'go.mod': 'module example.com/app\n' }),
        DEFAULT_LIMITS,
        allowedHosts(harness.env),
        () => undefined,
        async () => undefined,
        fetcher,
      ),
    ).rejects.toThrow(HermitboxError)
  })
})
