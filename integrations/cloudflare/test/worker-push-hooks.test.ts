// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the Cloudflare Worker extension hooks and lifecycle semantics
 * needed by `examples/push`: `HermitboxControl.resolveEnvOverrides()` and
 * `HERMITBOX_CONTAINER_IMAGE_ALIASES`, `HermitboxContainer.resolveTokenSecret()`,
 * HTTP `503` on booting container ports, `signalInstance('SIGTERM')` saving
 * `/data`, `SIGKILL` and failed-restore archive preservation, and stopped
 * snapshot cloning for both `DirectoryBackup` and `.tar.gz` archives.
 *
 * This module runs against an in-memory SQLite/R2/container harness rather
 * than a live Cloudflare deployment.
 */

import { Database } from 'bun:sqlite'
import { describe, expect, mock, test } from 'bun:test'
import type {
  ContainerInspection,
  ContainerSignal,
  ContainerSnapshotRecord,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import {
  CLOUDFLARE_MANAGED_IMAGE,
  type CloudflareContainerBootConfig,
} from '../src/index.ts'
import { RESTORE_READY_MARKER } from '../src/sandbox-exec.ts'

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

function createSql(db: Database) {
  return {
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
}

function createMemoryBucket() {
  const objects = new Map<string, Uint8Array>()
  const deletes: string[] = []
  const bucket = {
    put: async (
      key: string,
      value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | string,
    ) => {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(await new Response(value).arrayBuffer())
      objects.set(key, bytes)
    },
    get: async (key: string) => {
      const bytes = objects.get(key)
      if (!bytes) return null
      return {
        size: bytes.byteLength,
        body: new Blob([new Uint8Array(bytes)]).stream(),
        arrayBuffer: async () => {
          throw new Error(
            'Unexpected arrayBuffer() buffering during stream clone',
          )
        },
        json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      }
    },
    delete: async (key: string) => {
      deletes.push(key)
      objects.delete(key)
    },
  }
  return { bucket, objects, deletes }
}

async function createContainerHookHarness(options?: {
  tokenSecret?: string
  overrideSecret?: string
  shouldFailPortFetch?: () => boolean
  failNextRestore?: () => boolean
}) {
  const mod = (await import(sandboxWorkerPath)) as {
    HermitboxContainer: new (
      ctx: unknown,
      env: Record<string, unknown>,
    ) => {
      resolveTokenSecret(): Promise<string>
      readRecord(): Promise<ContainerInspection | null>
      startWithGeneration(
        id: string,
        generation: number,
        config: CloudflareContainerBootConfig,
      ): Promise<ContainerInspection>
      signalInstance(
        signal: ContainerSignal,
        generation?: number,
      ): Promise<void>
      wakeInstance(generation?: number): Promise<ContainerInspection>
      snapshotData(sandboxId: string): Promise<ContainerSnapshotRecord>
      restoreData(snapshotId: string, generation?: number): Promise<void>
      forwardPort(port: number, request: Request): Promise<Response>
    }
  }
  const BaseContainer = mod.HermitboxContainer
  class HookedContainer extends BaseContainer {
    override async resolveTokenSecret(): Promise<string> {
      if (options?.overrideSecret !== undefined) return options.overrideSecret
      return super.resolveTokenSecret()
    }
  }

  const db = new Database(':memory:')
  const kvStore = new Map<string, unknown>()
  const doStore = new Map<string, unknown>()
  const { bucket, objects, deletes } = createMemoryBucket()
  const startConfigs: Record<string, unknown>[] = []
  const restoredArchives: Uint8Array[] = []
  let currentData = new TextEncoder().encode('initial-data')
  let running = false
  let restoreMarked = false
  let sleepRequested = false
  let sleepQuiesced = false
  let currentAlarm: number | null = null
  let resolveMonitor: (() => void) | undefined
  let monitorPromise: Promise<void> = new Promise((resolve) => {
    resolveMonitor = resolve
  })

  const nativeContainer = {
    get running() {
      return running
    },
    start: (cfg: Record<string, unknown>) => {
      startConfigs.push(cfg)
      running = true
      restoreMarked = false
      sleepRequested = false
      sleepQuiesced = false
      monitorPromise = new Promise<void>((resolve) => {
        resolveMonitor = resolve
      })
    },
    monitor: () => monitorPromise,
    signal: (sig?: number | string) => {
      if (sleepRequested && sig !== 9 && sig !== 'SIGKILL') {
        currentData = new TextEncoder().encode(
          `${new TextDecoder().decode(currentData)}-quiesced`,
        )
        sleepQuiesced = true
        return
      }
      running = false
      resolveMonitor?.()
    },
    destroy: async () => {
      running = false
      restoreMarked = false
      sleepRequested = false
      sleepQuiesced = false
      resolveMonitor?.()
    },
    setInactivityTimeout: async () => undefined,
    interceptOutboundHttp: async () => undefined,
    interceptOutboundHttps: async () => undefined,
    interceptAllOutboundHttp: async () => undefined,
    getTcpPort: () => ({
      fetch: async (urlOrReq: string | Request) => {
        const target = typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url
        if (
          !target.startsWith('http://containerstarthealthcheck') &&
          options?.shouldFailPortFetch?.()
        ) {
          throw new Error('connection refused')
        }
        return Object.assign(
          new Response('port-ready', { status: StatusCodes.OK }),
          { webSocket: null },
        )
      },
    }),
    exec: async (
      command: string[],
      execOptions?: { stdin?: ReadableStream<Uint8Array> | 'pipe' },
    ) => {
      const tag = command[3] ?? ''
      let exitCode = 0
      let stdout = new Uint8Array()
      if (
        (command[0] === 'test' && command[1] === '-x') ||
        tag === 'hermitbox-shim-probe'
      ) {
        exitCode = 1
      } else if (tag === 'hermitbox-sleep') {
        const script = command[2] ?? ''
        if (script.includes('test -s')) {
          sleepRequested = true
          exitCode = 0
        } else if (script.includes('rm -f')) {
          sleepRequested = false
          sleepQuiesced = false
          exitCode = 0
        } else if (script.includes('test -e')) {
          exitCode = sleepQuiesced ? 0 : 1
        }
      } else if (tag === 'hermitbox-quiesce') {
        currentData = new TextEncoder().encode(
          `${new TextDecoder().decode(currentData)}-quiesced`,
        )
      } else if (
        tag === 'hermitbox-snapshot-tar' ||
        tag === 'hermitbox-state-backup'
      ) {
        stdout = new Uint8Array(currentData)
      } else if (
        tag === 'hermitbox-restore-tar' ||
        tag === 'hermitbox-state-restore'
      ) {
        if (options?.failNextRestore?.()) {
          return {
            stdin: null,
            stdout: null,
            stderr: null,
            output: async () => ({
              exitCode: 1,
              stdout: new Uint8Array(),
              stderr: new TextEncoder().encode('injected restore failure'),
            }),
            monitor: async () => undefined,
            kill: async () => undefined,
          }
        }
        if (execOptions?.stdin && execOptions.stdin !== 'pipe') {
          const bytes = new Uint8Array(
            await new Response(execOptions.stdin).arrayBuffer(),
          )
          restoredArchives.push(bytes)
          currentData = bytes
        }
      } else if (tag === 'hermitbox-restore-ready') {
        restoreMarked = true
      } else if (command[2]?.includes('test -e')) {
        exitCode = 0
      }
      return {
        stdin: null,
        stdout: null,
        stderr: null,
        output: async () => ({
          exitCode,
          stdout,
          stderr: new Uint8Array(),
        }),
        monitor: async () => undefined,
        kill: async () => undefined,
      }
    },
  }

  const ctx = {
    id: { toString: () => 'hook-do-id' },
    exports: { ContainerProxy: () => ({}) },
    storage: {
      sql: createSql(db),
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
    HERMITBOX_SCHEDULING_POLICY: 'durable_object',
    HERMITBOX_EDGE_DOMAIN: 'cf.test',
    SNAPSHOTS: bucket,
    ...(options?.tokenSecret
      ? { HERMITBOX_TOKEN_SECRET: options.tokenSecret }
      : { HERMITBOX_TOKEN_SECRET: 'fallback-env-secret' }),
  }

  const instance = new HookedContainer(ctx, env)

  return {
    instance,
    objects,
    deletes,
    startConfigs,
    restoredArchives,
    isRestoreMarked: () => restoreMarked,
    setData: (text: string) => {
      currentData = new TextEncoder().encode(text)
    },
    isRunning: () => running,
  }
}

const HOOK_BOOT_CONFIG: CloudflareContainerBootConfig = {
  image: CLOUDFLARE_MANAGED_IMAGE,
  imageKey: 'default',
  instanceType: 'lite',
  workdir: '/data',
  entrypoint: ['node', 'server.js'],
  ports: [8787],
  publicPorts: [8787],
  egress: {
    enableInternet: true,
    interceptHttps: false,
    hostFirewall: false,
  },
}

describe('Cloudflare push preset hooks and snapshot preservation', () => {
  test('HermitboxControl resolveEnvOverrides overrides API key and image aliases', async () => {
    const mod = (await import(controlWorkerPath)) as {
      HermitboxControl: new (
        ctx: unknown,
        env: Record<string, unknown>,
      ) => {
        resolveEnvOverrides(): Promise<Record<string, string | undefined>>
        fetch(req: Request): Promise<Response>
      }
    }
    const BaseControl = mod.HermitboxControl

    const startCalls: Array<{
      id: string
      generation: number
      config: CloudflareContainerBootConfig
    }> = []

    class OverrideControl extends BaseControl {
      override async resolveEnvOverrides() {
        return {
          HERMITBOX_API_KEY: 'derived-control-key',
          HERMITBOX_TOKEN_SECRET: 'derived-token-secret',
          HERMITBOX_PUBLIC_ORIGIN: 'https://hermitbox.internal',
          HERMITBOX_CONTAINER_IMAGE_ALIASES: JSON.stringify({
            'node:22-slim': 'preview',
          }),
        }
      }
    }

    const db = new Database(':memory:')
    const controlCtx = {
      storage: {
        sql: createSql(db),
        setAlarm: async () => undefined,
        deleteAlarm: async () => undefined,
      },
    }
    const stubFor = (name: string) => ({
      declaredImages: async () => ({ preview: 'preview-image' }),
      configuredInstanceType: async () => undefined,
      readRecord: async () =>
        name === '__images__'
          ? null
          : {
              id: name,
              generation: 1,
              state: 'running',
              backend: { engine: 'cloudflare', rootless: true },
              isolation: 'container',
              guarantees: {
                'own-kernel': false,
                'separate-users': false,
                'host-firewall': false,
                'memory-sleep': false,
                'browser-sandbox': false,
                'private-network': true,
                'private-pids': true,
                'cpu-limit': true,
                'memory-limit': true,
              },
              image: 'preview-image',
              lastChangeMs: Date.now(),
            },
      startWithGeneration: async (
        id: string,
        generation: number,
        config: CloudflareContainerBootConfig,
      ) => {
        startCalls.push({ id, generation, config })
        return {
          id,
          generation,
          state: 'running',
          backend: { engine: 'cloudflare', rootless: true },
          isolation: 'container',
          guarantees: {
            'own-kernel': false,
            'separate-users': false,
            'host-firewall': false,
            'memory-sleep': false,
            'browser-sandbox': false,
            'private-network': true,
            'private-pids': true,
            'cpu-limit': true,
            'memory-limit': true,
          },
          image: config.image,
          lastChangeMs: Date.now(),
        }
      },
      waitPorts: async () => undefined,
      setInactivity: async () => undefined,
      fetch: async () => new Response('ok'),
    })

    const control = new OverrideControl(controlCtx, {
      HERMITBOX_API_KEY: 'stale-env-key',
      HERMITBOX_PROJECT: 'push',
      HERMITBOX_SCHEDULING_POLICY: 'durable_object',
      HERMITBOX_CONTAINER: {
        idFromName: (name: string) => name,
        get: (id: string) => stubFor(id),
      },
    })

    const staleAuthRes = await control.fetch(
      new Request('https://hermitbox.internal/v1/project', {
        headers: { authorization: 'Bearer stale-env-key' },
      }),
    )
    expect(staleAuthRes.status).toBe(StatusCodes.UNAUTHORIZED)

    const createRes = await control.fetch(
      new Request('https://hermitbox.internal/v1/sandboxes', {
        method: 'POST',
        headers: {
          authorization: 'Bearer derived-control-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ image: 'node:22-slim' }),
      }),
    )
    expect(createRes.status).toBe(StatusCodes.CREATED)
    expect(startCalls).toHaveLength(1)
    expect(startCalls[0]?.config.image).toBe('preview-image')
    expect(startCalls[0]?.config.imageKey).toBe('preview')
  })

  test('HermitboxContainer resolveTokenSecret unseals secrets across stop and wake and returns 503 while booting', async () => {
    let portNotListening = true
    const h = await createContainerHookHarness({
      overrideSecret: 'custom-hook-secret',
      tokenSecret: 'unused-env-secret',
      shouldFailPortFetch: () => portNotListening,
    })

    await h.instance.startWithGeneration('sbx-secret', 1, {
      ...HOOK_BOOT_CONFIG,
      secrets: { API_TOKEN: 'sealed-value-1' },
    })

    const earlyRes = await h.instance.forwardPort(
      8787,
      new Request('https://sbx-secret-8787.cf.test/'),
    )
    expect(earlyRes.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)

    portNotListening = false
    const readyRes = await h.instance.forwardPort(
      8787,
      new Request('https://sbx-secret-8787.cf.test/'),
    )
    expect(readyRes.status).toBe(StatusCodes.OK)
    expect(await readyRes.text()).toBe('port-ready')

    h.setData('state-before-stop')
    await h.instance.signalInstance('SIGTERM', 1)
    expect(h.isRunning()).toBe(false)

    await h.instance.wakeInstance(1)
    expect(h.startConfigs.at(-1)?.env).toEqual({ API_TOKEN: 'sealed-value-1' })
    expect(
      h.restoredArchives.map((bytes) => new TextDecoder().decode(bytes)),
    ).toContain('state-before-stop-quiesced')
  })

  test('signalInstance SIGTERM saves /data, SIGKILL/failed restore keeps archive, and stopped snapshotData clones .tar.gz and DirectoryBackup', async () => {
    let failRestore = false
    const h = await createContainerHookHarness({
      failNextRestore: () => failRestore,
    })

    await h.instance.startWithGeneration('sbx-arch', 1, HOOK_BOOT_CONFIG)
    h.setData('stop-v1')
    await h.instance.signalInstance('SIGTERM', 1)
    expect(h.isRunning()).toBe(false)

    const tarKeysAfterStop = [...h.objects.keys()].filter((key) =>
      /^snapshots\/[^/]+\.tar\.gz$/.test(key),
    )
    expect(tarKeysAfterStop).toHaveLength(1)
    const firstArchiveKey = tarKeysAfterStop[0] as string

    // Clone .tar.gz while stopped
    const clonedTarSnap = await h.instance.snapshotData('sbx-arch')
    expect(h.objects.has(`snapshots/${clonedTarSnap.id}.tar.gz`)).toBe(true)
    expect(`snapshots/${clonedTarSnap.id}.tar.gz`).not.toBe(firstArchiveKey)
    expect(clonedTarSnap.sizeBytes).toBe(
      h.objects.get(firstArchiveKey)?.byteLength ?? -1,
    )

    // SIGKILL preserves prior sleepSnapshotId
    await h.instance.wakeInstance(1)
    h.setData('kill-unsaved')
    await h.instance.signalInstance('SIGTERM', 1)
    const secondKeys = [...h.objects.keys()].filter(
      (key) =>
        /^snapshots\/[^/]+\.tar\.gz$/.test(key) &&
        key !== `snapshots/${clonedTarSnap.id}.tar.gz`,
    )
    expect(secondKeys).toHaveLength(1)
    const keptKey = secondKeys[0] as string
    await h.instance.signalInstance('SIGKILL', 1)
    expect(h.objects.has(keptKey)).toBe(true)

    await h.instance.wakeInstance(1)
    expect(h.objects.has(keptKey)).toBe(false)
    h.setData('kill-unsaved-while-running')
    const keysBeforeRunningKill = [...h.objects.keys()].filter((key) =>
      /^snapshots\/[^/]+\.tar\.gz$/.test(key),
    ).length
    await h.instance.signalInstance('SIGKILL', 1)
    expect(
      [...h.objects.keys()].filter((key) =>
        /^snapshots\/[^/]+\.tar\.gz$/.test(key),
      ).length,
    ).toBe(keysBeforeRunningKill)

    // Failing restoreData keeps kept sleepSnapshotId; succeeding restoreData drops superseded sleepSnapshotId
    await h.instance.startWithGeneration('sbx-arch', 2, {
      ...HOOK_BOOT_CONFIG,
      snapshotId: clonedTarSnap.id,
    })
    expect(
      ((h.startConfigs.at(-1)?.entrypoint as string[] | undefined) ?? []).join(
        ' ',
      ),
    ).toContain(RESTORE_READY_MARKER)

    // Signal SIGTERM on gen 2 creates new sleepSnapshotId, then failed restoreData on gen 3 preserves it
    h.setData('before-fork')
    await h.instance.signalInstance('SIGTERM', 2)
    await h.instance.startWithGeneration('sbx-arch', 3, {
      ...HOOK_BOOT_CONFIG,
      snapshotId: clonedTarSnap.id,
    })
    const keysBeforeFailedRestore = [...h.objects.keys()].filter((key) =>
      /^snapshots\/[^/]+\.tar\.gz$/.test(key),
    )
    expect(keysBeforeFailedRestore.length).toBeGreaterThanOrEqual(2)
    expect(h.isRestoreMarked()).toBe(false)

    failRestore = true
    await expect(h.instance.restoreData(clonedTarSnap.id, 3)).rejects.toThrow()
    expect(h.isRestoreMarked()).toBe(false)
    // Prior gen sleep archive not yet dropped on failed restore
    const remainingCountOnFail = [...h.objects.keys()].filter((key) =>
      /^snapshots\/[^/]+\.tar\.gz$/.test(key),
    ).length
    expect(remainingCountOnFail).toBe(keysBeforeFailedRestore.length)

    failRestore = false
    await h.instance.restoreData(clonedTarSnap.id, 3)
    expect(h.isRestoreMarked()).toBe(true)
    const remainingCountOnSuccess = [...h.objects.keys()].filter((key) =>
      /^snapshots\/[^/]+\.tar\.gz$/.test(key),
    ).length
    expect(remainingCountOnSuccess).toBe(keysBeforeFailedRestore.length - 1)
    expect(h.deletes).not.toContain(`snapshots/${clonedTarSnap.id}.tar.gz`)

    // Verify cloning DirectoryBackup record when stopped
    const dirId = '22222222-2222-4222-8222-222222222222'
    const dirBytes = new TextEncoder().encode('zstd-directory-backup')
    await h.objects.set(
      `snapshots/records/${dirId}.json`,
      new TextEncoder().encode(
        JSON.stringify({
          id: dirId,
          dir: '/data',
          size: dirBytes.byteLength,
          sha256: 'b'.repeat(64),
          format: 'tar+zstd/1',
        }),
      ),
    )
    await h.objects.set(`snapshots/${dirId}.tar.zst`, dirBytes)
    const { cloneSnapshotArchive } = await import(
      ['..', 'worker', 'snapshot-archive.ts'].join('/')
    )
    const dirClone = await cloneSnapshotArchive(
      {
        get: async (key: string) => {
          const bytes = h.objects.get(key)
          if (!bytes) return null
          return {
            size: bytes.byteLength,
            body: new Blob([new Uint8Array(bytes)]).stream(),
            arrayBuffer: async () => {
              throw new Error(
                'Unexpected arrayBuffer() buffering during stream clone',
              )
            },
            json: async () => JSON.parse(new TextDecoder().decode(bytes)),
          }
        },
        put: async (
          key: string,
          value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | string,
        ) => {
          if (typeof value === 'string') {
            h.objects.set(key, new TextEncoder().encode(value))
          } else if (value instanceof Uint8Array) {
            h.objects.set(key, new Uint8Array(value))
          } else if (value instanceof ArrayBuffer) {
            h.objects.set(key, new Uint8Array(value))
          } else {
            h.objects.set(
              key,
              new Uint8Array(await new Response(value).arrayBuffer()),
            )
          }
        },
      } as never,
      dirId,
      'sbx-arch',
    )
    expect(dirClone.id).not.toBe(dirId)
    expect(dirClone.sizeBytes).toBe(dirBytes.byteLength)
    expect(h.objects.has(`snapshots/records/${dirClone.id}.json`)).toBe(true)
    expect(h.objects.has(`snapshots/${dirClone.id}.tar.zst`)).toBe(true)
    expect(
      new TextDecoder().decode(
        h.objects.get(`snapshots/${dirClone.id}.tar.zst`),
      ),
    ).toBe('zstd-directory-backup')
    expect(keptKey).toBeDefined()
  })
})
