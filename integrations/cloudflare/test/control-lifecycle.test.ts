// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Targeted edge-case tests for `@hermitbox/cloudflare` control-plane and agent
 * handlers: concurrent create idempotency reservation, `keepAlive` lifetime
 * bounds, and `stdoutTruncated` / `stderrTruncated` reporting beyond
 * `SDK_DEFAULTS.captureBytes`.
 * Does not exercise Durable Object SQLite storage or live Cloudflare workers.
 */

import { describe, expect, test } from 'bun:test'
import type { ContainerInspection } from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  CLOUDFLARE_CAPABILITIES,
  CloudflareContainerBackend,
  type CloudflareContainerHost,
  type CloudflareInstanceTypeName,
  type ControlStore,
  handleAgentRequest,
  handleControlRequest,
  ProcessRegistry,
  parseCloudflareInstanceType,
  type StoredSandbox,
  type StoredSnapshot,
} from '../src/index.ts'

const API_KEY = 'hbx-test-key'
const TOKEN_SECRET = 'hbx-test-secret'

function createMinimalControlHarness(options?: {
  configuredInstanceType?: () => CloudflareInstanceTypeName | undefined
  omitLogs?: boolean
  onStart?: () => Promise<void> | void
  onWaitForPorts?: () => Promise<void>
  onRestore?: () => Promise<void>
  onPutIdempotent?: () => Promise<void>
}) {
  const sandboxes = new Map<string, StoredSandbox>()
  const snapshots = new Map<string, StoredSnapshot>()
  const inspections = new Map<string, ContainerInspection>()
  const idempotent = new Map<
    string,
    Awaited<ReturnType<ControlStore['getIdempotent']>>
  >()
  let bootStarts = 0
  const bootConfigs: Array<{
    id: string
    generation: number
    egress: {
      enableInternet: boolean
      allowedHosts?: string[]
      deniedHosts?: string[]
      interceptHttps: boolean
      hostFirewall: boolean
    }
  }> = []

  const host: CloudflareContainerHost = {
    declaredImages: () => ({
      default: 'registry.cloudflare.com/test/node:24',
      node: 'registry.cloudflare.com/test/node:24',
      python: 'registry.cloudflare.com/test/python:3.12',
    }),
    configuredInstanceType: options?.configuredInstanceType,
    instance: (id) => ({
      readRecord: async () => inspections.get(id) ?? null,
      startWithGeneration: async (generation, config) => {
        bootStarts += 1
        bootConfigs.push({ id, generation, egress: config.egress })
        await options?.onStart?.()
        const rec: ContainerInspection = {
          id,
          generation,
          state: 'running',
          backend: { engine: 'cloudflare', rootless: true },
          isolation: 'container',
          guarantees: {
            'memory-limit': true,
            'cpu-limit': true,
            'private-network': true,
            'private-pids': true,
            'host-firewall': config.egress.hostFirewall,
            'own-kernel': false,
            'memory-sleep': false,
            'separate-users': false,
            'browser-sandbox': false,
          },
          image: config.image,
        }
        inspections.set(id, rec)
        return rec
      },
      endpoint: async (port) => ({
        port,
        host: `${id}-${port}.cf.test`,
        url: `https://${id}-${port}.cf.test`,
        protocol: 'https',
      }),
      waitForPorts: async () => {
        await options?.onWaitForPorts?.()
      },
      signal: async () => undefined,
      sleep: async () => undefined,
      wake: async () => {
        const rec = inspections.get(id)
        if (!rec) throw new Error('missing')
        return rec
      },
      destroy: async () => {
        inspections.delete(id)
      },
      exec: async () => ({
        code: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 1,
      }),
      ...(options?.omitLogs ? {} : { logs: async () => '' }),
      setInactivityTimeout: async () => undefined,
      snapshot: async () => ({
        id: 'snap-1',
        sizeBytes: 0,
        at: new Date().toISOString(),
        dir: '/data',
      }),
      restore: async () => {
        await options?.onRestore?.()
      },
    }),
    deleteSnapshot: async () => true,
  }

  const store: ControlStore = {
    getSandbox: async (id) => sandboxes.get(id) ?? null,
    findSandboxByName: async (project, name) =>
      [...sandboxes.values()].find(
        (s) => s.project === project && s.name === name,
      ) ?? null,
    listSandboxes: async (project) =>
      [...sandboxes.values()].filter((s) => s.project === project),
    listAllSandboxes: async () => [...sandboxes.values()],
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
    getIdempotent: async (project, key) =>
      idempotent.get(`${project}:${key}`) ?? null,
    putIdempotent: async (project, key, entry) => {
      await options?.onPutIdempotent?.()
      idempotent.set(`${project}:${key}`, entry)
    },
  }

  const backend = new CloudflareContainerBackend(host)
  const send = (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ) =>
    handleControlRequest(
      new Request(`https://cf.example${path}`, {
        method,
        headers: {
          authorization: `Bearer ${API_KEY}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      {
        apiKey: API_KEY,
        tokenSecret: TOKEN_SECRET,
        backend,
        store,
        edgeDomain: 'cf.example',
      },
    )
  const request = (path: string, body: unknown, idempotencyKey?: string) =>
    send('POST', path, body, idempotencyKey)

  return {
    backend,
    sandboxes,
    inspections,
    snapshots,
    request,
    get: (path: string) => send('GET', path),
    bootStartCount: () => bootStarts,
    bootConfigs,
  }
}

const noopFiles = {
  readFile: async () => new Uint8Array(),
  writeFile: async () => undefined,
  removeFile: async () => undefined,
  stat: async () => ({
    name: 'data',
    kind: 'directory' as const,
    size: 0,
    modified: 0,
  }),
  list: async () => [],
  mkdir: async () => undefined,
  move: async () => undefined,
}

describe('Cloudflare control and agent edge cases', () => {
  test('deduplicates concurrent create calls sharing an Idempotency-Key', async () => {
    const harness = createMinimalControlHarness()
    const origStart = harness.backend.start.bind(harness.backend)
    let bootStarts = 0
    let markEntered: () => void = () => undefined
    const enteredBoot = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    let releaseBoot: () => void = () => undefined
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve
    })
    harness.backend.start = async (spec) => {
      bootStarts += 1
      markEntered()
      await bootGate
      return origStart(spec)
    }

    const firstReq = harness.request(
      '/v1/sandboxes',
      { image: 'node' },
      'concurrent-create-key',
    )
    await enteredBoot
    const secondReq = harness.request(
      '/v1/sandboxes',
      { image: 'node' },
      'concurrent-create-key',
    )
    const mismatchReq = harness.request(
      '/v1/sandboxes',
      { image: 'python' },
      'concurrent-create-key',
    )
    releaseBoot()

    const [firstRes, secondRes, mismatchRes] = await Promise.all([
      firstReq,
      secondReq,
      mismatchReq,
    ])
    expect(firstRes.status).toBe(StatusCodes.CREATED)
    expect(secondRes.status).toBe(StatusCodes.CREATED)
    expect(mismatchRes.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)

    const firstView = (await firstRes.json()) as { id: string }
    const secondView = (await secondRes.json()) as { id: string }
    const mismatchErr = (await mismatchRes.json()) as {
      error: { code: string }
    }
    expect(secondView.id).toBe(firstView.id)
    expect(mismatchErr.error.code).toBe('idempotency_key_reused')
    expect(bootStarts).toBe(1)
    expect(harness.sandboxes.size).toBe(1)
  })

  test('keepAlive preserves unlimited lifetimes and never shortens deadlines', async () => {
    const harness = createMinimalControlHarness()

    const unlimitedRes = await harness.request('/v1/sandboxes', {
      image: 'node',
    })
    const unlimited = (await unlimitedRes.json()) as { id: string }
    const keptUnlimited = (await (
      await harness.request(`/v1/sandboxes/${unlimited.id}/lifetime`, {
        keepAlive: 60,
      })
    ).json()) as { expiresAt: string | null }
    expect(keptUnlimited.expiresAt).toBe(null)

    const ttlRes = await harness.request('/v1/sandboxes', {
      image: 'node',
      ttl: 3600,
    })
    const ttlBox = (await ttlRes.json()) as {
      id: string
      expiresAt: string | null
    }
    const initialMs = Date.parse(ttlBox.expiresAt ?? '')

    const shorter = (await (
      await harness.request(`/v1/sandboxes/${ttlBox.id}/lifetime`, {
        keepAlive: 30,
      })
    ).json()) as { expiresAt: string | null }
    expect(Date.parse(shorter.expiresAt ?? '')).toBeGreaterThanOrEqual(
      initialMs,
    )

    const longer = (await (
      await harness.request(`/v1/sandboxes/${ttlBox.id}/lifetime`, {
        keepAlive: 7200,
      })
    ).json()) as { expiresAt: string | null }
    expect(Date.parse(longer.expiresAt ?? '')).toBeGreaterThan(initialMs)
  })

  test('reports stdoutTruncated and stderrTruncated beyond captureBytes', async () => {
    const runAndReadExit = async (stdout: string, stderr: string) => {
      const reg = new ProcessRegistry()
      const startRes = await handleAgentRequest(
        new Request('https://cf.example/_hermitbox/processes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: ['cat'] }),
        }),
        {
          exec: async () => ({
            code: 0,
            stdout,
            stderr,
            timedOut: false,
            killed: false,
            durationMs: 2,
          }),
          files: noopFiles,
        },
        reg,
      )
      expect(startRes.status).toBe(StatusCodes.OK)
      const { id } = (await startRes.json()) as { id: string }
      const outRes = await handleAgentRequest(
        new Request(`https://cf.example/_hermitbox/processes/${id}/output`),
        {
          exec: async () => {
            throw new Error('unexpected exec')
          },
          files: noopFiles,
        },
        reg,
      )
      const events = (await outRes.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string
              result?: { stdoutTruncated: boolean; stderrTruncated: boolean }
            },
        )
      return events.find((event) => event.type === 'exit')?.result
    }

    const oversized = 'x'.repeat(SDK_DEFAULTS.captureBytes + 1024)
    expect(await runAndReadExit(oversized, '')).toMatchObject({
      stdoutTruncated: true,
      stderrTruncated: false,
    })
    expect(await runAndReadExit('', oversized)).toMatchObject({
      stdoutTruncated: false,
      stderrTruncated: true,
    })
  })

  test('enforces single-image instance sizing without mutating state', async () => {
    expect(parseCloudflareInstanceType(undefined)).toBe('lite')
    expect(() => parseCloudflareInstanceType('unknown-tier')).toThrow(
      /Unknown Cloudflare instance type/,
    )

    const liteHarness = createMinimalControlHarness({
      configuredInstanceType: () => 'lite',
    })
    const okLite = await liteHarness.request('/v1/sandboxes', {
      image: 'node',
    })
    expect(okLite.status).toBe(StatusCodes.CREATED)
    expect(liteHarness.bootStartCount()).toBe(1)

    for (const body of [
      { image: 'node', resources: { memoryMb: 2048 } },
      { image: 'node', units: 2 },
    ]) {
      const refused = await liteHarness.request('/v1/sandboxes', body)
      expect(refused.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
      const err = (await refused.json()) as { error: { code: string } }
      expect(err.error.code).toBe('unsupported_resources')
    }
    expect(liteHarness.bootStartCount()).toBe(1)

    const stdHarness = createMinimalControlHarness({
      configuredInstanceType: () => 'standard-1',
    })
    const okStd = await stdHarness.request('/v1/sandboxes', {
      image: 'node',
      resources: { memoryMb: 2048 },
    })
    expect(okStd.status).toBe(StatusCodes.CREATED)

    const tooLarge = await stdHarness.request('/v1/sandboxes', {
      image: 'node',
      resources: { memoryMb: 8192 },
    })
    expect(tooLarge.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(stdHarness.bootStartCount()).toBe(1)
  })

  test('refuses container logs endpoint with 422 unsupported_capability when omitted', async () => {
    const harness = createMinimalControlHarness({ omitLogs: true })
    const created = await harness.request('/v1/sandboxes', { image: 'node' })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id } = (await created.json()) as { id: string }

    const logsRes = await harness.get(`/v1/sandboxes/${id}/logs`)
    expect(logsRes.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const err = (await logsRes.json()) as {
      error: { code: string; details?: { missing?: string } }
    }
    expect(err.error.code).toBe('unsupported_capability')
    expect(err.error.details?.missing).toBe('logs')
  })

  test('destroys started containers when waitForPorts fails and allows idempotent retry', async () => {
    let failWait = true
    const harness = createMinimalControlHarness({
      onWaitForPorts: async () => {
        if (failWait) throw new Error('port timed out')
      },
    })

    const failedRes = await harness.request(
      '/v1/sandboxes',
      { image: 'node', ports: [{ port: 8080, audience: 'public' }] },
      'retry-after-port-failure',
    )
    expect(failedRes.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR)
    expect(harness.inspections.size).toBe(0)
    expect(harness.sandboxes.size).toBe(0)

    failWait = false
    const retriedRes = await harness.request(
      '/v1/sandboxes',
      { image: 'node', ports: [{ port: 8080, audience: 'public' }] },
      'retry-after-port-failure',
    )
    expect(retriedRes.status).toBe(StatusCodes.CREATED)
    expect(harness.inspections.size).toBe(1)
    expect(harness.sandboxes.size).toBe(1)
  })

  test('destroys started containers when snapshot restore or putIdempotent fails', async () => {
    let failRestore = true
    const restoreHarness = createMinimalControlHarness({
      onRestore: async () => {
        if (failRestore) throw new Error('restore failed')
      },
    })
    const donorRes = await restoreHarness.request('/v1/sandboxes', {
      image: 'node',
      entrypoint: ['node', 'app.js'],
    })
    const donor = (await donorRes.json()) as { id: string }
    const snapRes = await restoreHarness.request(
      `/v1/sandboxes/${donor.id}/snapshots`,
      {},
    )
    const snap = (await snapRes.json()) as { id: string }
    restoreHarness.sandboxes.delete(donor.id)
    restoreHarness.inspections.delete(donor.id)

    const failedFork = await restoreHarness.request(
      `/v1/snapshots/${snap.id}/sandboxes`,
      { image: 'node' },
    )
    expect(failedFork.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR)
    expect(restoreHarness.inspections.size).toBe(0)
    expect(restoreHarness.sandboxes.size).toBe(0)

    failRestore = false
    const okFork = await restoreHarness.request('/v1/sandboxes', {
      image: 'node',
      snapshot: snap.id,
    })
    expect(okFork.status).toBe(StatusCodes.CREATED)
    expect(restoreHarness.inspections.size).toBe(1)
    expect(restoreHarness.sandboxes.size).toBe(1)

    const idempHarness = createMinimalControlHarness({
      onPutIdempotent: async () => {
        throw new Error('sqlite write failed')
      },
    })
    const failedCreate = await idempHarness.request(
      '/v1/sandboxes',
      { image: 'node' },
      'cleanup-on-idemp-write-error',
    )
    expect(failedCreate.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR)
    expect(idempHarness.inspections.size).toBe(0)
    expect(idempHarness.sandboxes.size).toBe(0)
  })

  test('restores snapshot data before checking application port readiness', async () => {
    const order: string[] = []
    const harness = createMinimalControlHarness({
      onStart: () => {
        order.push('start')
      },
      onRestore: async () => {
        order.push('restore')
      },
      onWaitForPorts: async () => {
        order.push('waitForPorts')
      },
    })
    const donorRes = await harness.request('/v1/sandboxes', {
      image: 'node',
      entrypoint: ['node', 'app.js'],
    })
    const donor = (await donorRes.json()) as { id: string }
    const snapRes = await harness.request(
      `/v1/sandboxes/${donor.id}/snapshots`,
      {},
    )
    const snap = (await snapRes.json()) as { id: string }

    order.length = 0
    const forkedRes = await harness.request(
      `/v1/snapshots/${snap.id}/sandboxes`,
      {
        image: 'node',
        ports: [{ name: 'web', port: 8080, audience: 'public' }],
      },
    )
    expect(forkedRes.status).toBe(StatusCodes.CREATED)
    expect(order).toEqual(['start', 'restore', 'waitForPorts'])
  })

  test('explicitly refuses user, processes, and other unsupported MakeRequest options', async () => {
    const harness = createMinimalControlHarness()
    const rejectedCases: Array<{
      body: Record<string, unknown>
      code: string
    }> = [
      {
        body: { image: 'node', user: '1000:1000' },
        code: 'unsupported_capability',
      },
      {
        body: {
          image: 'node',
          processes: [{ name: 'worker', command: ['node', 'worker.js'] }],
        },
        code: 'unsupported_capability',
      },
      {
        body: { image: 'node', template: 'node-24' },
        code: 'unsupported_capability',
      },
      {
        body: { image: 'node', storage: { mountPath: '/persist', sizeGb: 5 } },
        code: 'unsupported_capability',
      },
      {
        body: { image: 'node', sparePorts: 2 },
        code: 'unsupported_capability',
      },
      {
        body: {
          image: 'node',
          restart: { policy: 'on-failure', maxRetries: 2 },
        },
        code: 'unsupported_capability',
      },
      {
        body: { image: 'node', autoDelete: true },
        code: 'unsupported_capability',
      },
      {
        body: { image: 'node', region: 'eu-west' },
        code: 'unsupported_capability',
      },
      {
        body: { image: 'node', resources: { memoryMb: 256, pidsLimit: 64 } },
        code: 'unsupported_resources',
      },
      {
        body: {
          image: 'node',
          resources: { memoryMb: 256, cpuReservationMillis: 100 },
        },
        code: 'unsupported_resources',
      },
      {
        body: {
          image: 'node',
          ports: [
            { name: 'dns', port: 5353, protocol: 'udp', audience: 'public' },
          ],
        },
        code: 'unsupported_capability',
      },
      {
        body: {
          image: 'node',
          ports: [
            { name: 'tls-web', port: 8443, front: 'tls', audience: 'public' },
          ],
        },
        code: 'unsupported_capability',
      },
      {
        body: {
          image: 'node',
          ports: [
            { name: 'web', port: 8080, alias: 'custom', audience: 'public' },
          ],
        },
        code: 'unsupported_capability',
      },
    ]

    for (const item of rejectedCases) {
      const res = await harness.request('/v1/sandboxes', item.body)
      expect(res.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
      const err = (await res.json()) as { error: { code: string } }
      expect(err.error.code).toBe(item.code)
    }
    expect(harness.bootStartCount()).toBe(0)
  })
})

describe('Cloudflare agent, network, and process retention edge cases', () => {
  test('refuses PTY requests and advertises pty: false', async () => {
    expect(CLOUDFLARE_CAPABILITIES.pty).toBe(false)

    let execCalled = false
    let spawnCalled = false
    const runtime = {
      exec: async () => {
        execCalled = true
        return {
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          killed: false,
          durationMs: 1,
        }
      },
      spawn: async () => {
        spawnCalled = true
        return {
          pid: 1,
          promise: Promise.resolve({
            code: 0,
            stdout: '',
            stderr: '',
            timedOut: false,
            killed: false,
            durationMs: 1,
          }),
          signal: async () => undefined,
        }
      },
      files: noopFiles,
    }

    for (const body of [
      { command: ['sh'], pty: true },
      { command: ['sh'], rows: 24, cols: 80 },
    ]) {
      const res = await handleAgentRequest(
        new Request('https://cf.example/_hermitbox/processes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        runtime,
        new ProcessRegistry(),
      )
      expect(res.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
      const err = (await res.json()) as {
        error: { code: string; message: string }
      }
      expect(err.error.code).toBe('unsupported_capability')
      expect(err.error.message).toMatch(/PTY/)
    }
    expect(execCalled).toBe(false)
    expect(spawnCalled).toBe(false)

    for (const termPath of [
      '/_hermitbox/terminal',
      '/_hermitbox/processes/p1/terminal',
    ]) {
      const res = await handleAgentRequest(
        new Request(`https://cf.example${termPath}`),
        runtime,
        new ProcessRegistry(),
      )
      expect(res.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
      const err = (await res.json()) as {
        error: { code: string; message: string }
      }
      expect(err.error.code).toBe('unsupported_capability')
      expect(err.error.message).toMatch(/PTY/)
    }
  })

  test('reserves sandbox names before startup and releases on failure', async () => {
    let delayStart = true
    let markEntered: () => void = () => undefined
    const enteredBoot = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    let releaseBoot: () => void = () => undefined
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve
    })
    const harness = createMinimalControlHarness({
      onStart: async () => {
        if (!delayStart) return
        markEntered()
        await bootGate
      },
    })

    const reqA = harness.request(
      '/v1/sandboxes',
      { image: 'node', name: 'unique-box' },
      'key-a',
    )
    await enteredBoot
    const reqB = harness.request(
      '/v1/sandboxes',
      { image: 'node', name: 'unique-box' },
      'key-b',
    )
    releaseBoot()
    delayStart = false

    const [resA, resB] = await Promise.all([reqA, reqB])
    expect(resA.status).toBe(StatusCodes.CREATED)
    expect(resB.status).toBe(StatusCodes.CONFLICT)
    expect(
      ((await resB.json()) as { error: { code: string } }).error.code,
    ).toBe('name_conflict')
    expect(harness.bootStartCount()).toBe(1)
    expect(harness.sandboxes.size).toBe(1)

    let failPort = true
    const releaseHarness = createMinimalControlHarness({
      onWaitForPorts: async () => {
        if (failPort) throw new Error('port failed')
      },
    })
    const failed = await releaseHarness.request('/v1/sandboxes', {
      image: 'node',
      name: 'reusable-name',
      ports: [{ name: 'web', port: 8080, audience: 'public' }],
    })
    expect(failed.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR)

    failPort = false
    const succeeded = await releaseHarness.request('/v1/sandboxes', {
      image: 'node',
      name: 'reusable-name',
      ports: [{ name: 'web', port: 8080, audience: 'public' }],
    })
    expect(succeeded.status).toBe(StatusCodes.CREATED)
    expect(releaseHarness.sandboxes.size).toBe(1)
  })

  test('reconciles runtime state on GET and list requests after container exit', async () => {
    const harness = createMinimalControlHarness()
    const created = await harness.request('/v1/sandboxes', { image: 'node' })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id } = (await created.json()) as { id: string }

    const inspection = harness.inspections.get(id)
    expect(inspection).toBeDefined()
    if (inspection) {
      harness.inspections.set(id, { ...inspection, state: 'stopped' })
    }

    const gotRes = await harness.get(`/v1/sandboxes/${id}`)
    expect(gotRes.status).toBe(StatusCodes.OK)
    expect(((await gotRes.json()) as { state: string }).state).toBe('stopped')
    expect(harness.sandboxes.get(id)?.state).toBe('stopped')

    const stoppedList = await harness.get('/v1/sandboxes?state=stopped')
    expect(stoppedList.status).toBe(StatusCodes.OK)
    expect(
      ((await stoppedList.json()) as { sandboxes: Array<{ id: string }> })
        .sandboxes,
    ).toHaveLength(1)

    const runningList = await harness.get('/v1/sandboxes?state=running')
    expect(runningList.status).toBe(StatusCodes.OK)
    expect(
      ((await runningList.json()) as { sandboxes: Array<{ id: string }> })
        .sandboxes,
    ).toHaveLength(0)
  })

  test('propagates exec output truncation flags in /v1/sandboxes/:id/exec NDJSON', async () => {
    const harness = createMinimalControlHarness()
    const created = await harness.request('/v1/sandboxes', { image: 'node' })
    const { id } = (await created.json()) as { id: string }

    harness.backend.exec = async () => ({
      code: 0,
      stdout: 'cut-out',
      stderr: 'full-err',
      stdoutTruncated: true,
      stderrTruncated: false,
      timedOut: false,
      killed: false,
      durationMs: 4,
    })

    const res = await harness.request(`/v1/sandboxes/${id}/exec`, {
      command: ['sh', '-c', 'echo cut-out'],
    })
    expect(res.status).toBe(StatusCodes.OK)
    const events = (await res.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; truncated?: boolean })
    expect(events.find((e) => e.type === 'stdout')?.truncated).toBe(true)
    expect(events.find((e) => e.type === 'stderr')?.truncated).toBe(false)
  })

  test('forwards expected generation to runtime.restore and rejects stale generations', async () => {
    const received: Array<{ id: string; snap: string; gen?: number }> = []
    let currentGen = 2
    const backend = new CloudflareContainerBackend({
      declaredImages: () => ({ default: 'node:24' }),
      instance: (id) => ({
        readRecord: async () => ({
          id,
          generation: currentGen,
          state: 'running',
          backend: { engine: 'cloudflare', rootless: true },
          isolation: 'container',
          guarantees: CLOUDFLARE_CAPABILITIES.guarantees,
        }),
        startWithGeneration: async () => {
          throw new Error('unused')
        },
        endpoint: async () => {
          throw new Error('unused')
        },
        waitForPorts: async () => undefined,
        signal: async () => undefined,
        sleep: async () => undefined,
        wake: async () => {
          throw new Error('unused')
        },
        destroy: async () => undefined,
        exec: async () => {
          throw new Error('unused')
        },
        setInactivityTimeout: async () => undefined,
        restore: async (sbId, snapId, gen) => {
          received.push({ id: sbId, snap: snapId, gen })
        },
      }),
    })

    await expect(backend.restore('sb-1', 'snap-9', 1)).rejects.toThrow(/fenced/)
    expect(received).toHaveLength(0)

    await backend.restore('sb-1', 'snap-9', 2)
    expect(received).toEqual([{ id: 'sb-1', snap: 'snap-9', gen: 2 }])

    currentGen = 3
    await expect(backend.restore('sb-1', 'snap-9', 2)).rejects.toThrow(/fenced/)
  })

  test('refuses dynamic port expose and unexpose with 422 when callbacks are absent', async () => {
    const runtime = {
      exec: async () => ({
        code: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 1,
      }),
      files: noopFiles,
    }
    const postRes = await handleAgentRequest(
      new Request('https://cf.example/_hermitbox/ports', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ port: 8080 }),
      }),
      runtime,
      new ProcessRegistry(),
    )
    expect(postRes.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(
      ((await postRes.json()) as { error: { code: string } }).error.code,
    ).toBe('unsupported_capability')

    const delRes = await handleAgentRequest(
      new Request('https://cf.example/_hermitbox/ports/8080', {
        method: 'DELETE',
      }),
      runtime,
      new ProcessRegistry(),
    )
    expect(delRes.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(
      ((await delRes.json()) as { error: { code: string } }).error.code,
    ).toBe('unsupported_capability')
  })

  test('retains saved egress rules across network toggle to none, stop/start, snapshot/fork, and restore to internet', async () => {
    const restrictedPolicy = {
      enableInternet: false,
      allowedHosts: ['registry.npmjs.org'],
      deniedHosts: ['blocked.example'],
      interceptHttps: true,
      hostFirewall: true,
    }
    const offlinePolicy = {
      enableInternet: false,
      allowedHosts: [],
      deniedHosts: [],
      interceptHttps: false,
      hostFirewall: true,
    }
    const harness = createMinimalControlHarness()
    const createRes = await harness.request('/v1/sandboxes', {
      image: 'node',
      entrypoint: ['node', 'app.js'],
      egress: {
        allow: ['registry.npmjs.org'],
        deny: ['blocked.example'],
      },
    })
    expect(createRes.status).toBe(StatusCodes.CREATED)
    const created = (await createRes.json()) as { id: string }
    expect(harness.bootConfigs.at(-1)?.egress).toEqual(restrictedPolicy)

    const offRes = await harness.request(
      `/v1/sandboxes/${created.id}/network`,
      { network: 'none' },
    )
    expect(offRes.status).toBe(StatusCodes.OK)
    expect(harness.bootConfigs.at(-1)?.egress).toEqual(offlinePolicy)
    expect(harness.sandboxes.get(created.id)?.spec.egress).toEqual({
      allow: ['registry.npmjs.org'],
      deny: ['blocked.example'],
    })

    expect(
      (await harness.request(`/v1/sandboxes/${created.id}/stop`, {})).status,
    ).toBe(StatusCodes.OK)
    expect(
      (await harness.request(`/v1/sandboxes/${created.id}/start`, {})).status,
    ).toBe(StatusCodes.OK)
    expect(harness.bootConfigs.at(-1)?.egress).toEqual(offlinePolicy)

    const snapRes = await harness.request(
      `/v1/sandboxes/${created.id}/snapshots`,
      {},
    )
    expect(snapRes.status).toBe(StatusCodes.CREATED)
    const snap = (await snapRes.json()) as { id: string }

    const forkRes = await harness.request('/v1/sandboxes', {
      snapshot: snap.id,
    })
    expect(forkRes.status).toBe(StatusCodes.CREATED)
    const forked = (await forkRes.json()) as { id: string }
    expect(harness.bootConfigs.at(-1)?.egress).toEqual(offlinePolicy)

    const forkOnRes = await harness.request(
      `/v1/sandboxes/${forked.id}/network`,
      { network: 'internet' },
    )
    expect(forkOnRes.status).toBe(StatusCodes.OK)
    expect(harness.bootConfigs.at(-1)?.egress).toEqual(restrictedPolicy)

    const origOnRes = await harness.request(
      `/v1/sandboxes/${created.id}/network`,
      { network: 'internet' },
    )
    expect(origOnRes.status).toBe(StatusCodes.OK)
    expect(harness.bootConfigs.at(-1)?.egress).toEqual(restrictedPolicy)
  })

  test('bounds completed processes by count and retires matching idempotency keys while keeping running entries', async () => {
    const registry = new ProcessRegistry({
      maxCompletedProcesses: 2,
      maxCompletedBytes: 10 * SDK_DEFAULTS.captureBytes,
    })
    let releaseRunning: () => void = () => undefined
    const runningGate = new Promise<void>((resolve) => {
      releaseRunning = resolve
    })
    const runtime = {
      exec: async (req: { command: string | string[] }) => {
        const label = Array.isArray(req.command)
          ? req.command.join(' ')
          : req.command
        if (label === 'hold') {
          await runningGate
        }
        return {
          code: 0,
          stdout: label,
          stderr: '',
          timedOut: false,
          killed: false,
          durationMs: 1,
        }
      },
      files: noopFiles,
    }

    const startProc = async (command: string[], idempotencyKey: string) => {
      const res = await handleAgentRequest(
        new Request('https://cf.example/_hermitbox/processes', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify({ command }),
        }),
        runtime,
        registry,
      )
      expect(res.status).toBe(StatusCodes.OK)
      return (await res.json()) as { id: string }
    }

    const active = await startProc(['hold'], 'keep-running')
    const completed: Array<{ id: string }> = []
    for (let i = 0; i < 4; i += 1) {
      const started = await startProc(['echo', `item-${i}`], `done-${i}`)
      const waitRes = await handleAgentRequest(
        new Request(
          `https://cf.example/_hermitbox/processes/${started.id}/wait`,
        ),
        runtime,
        registry,
      )
      expect(waitRes.status).toBe(StatusCodes.OK)
      completed.push(started)
    }

    const listRes = await handleAgentRequest(
      new Request('https://cf.example/_hermitbox/processes'),
      runtime,
      registry,
    )
    const listedIds = (
      (await listRes.json()) as { processes: Array<{ id: string }> }
    ).processes.map((item) => item.id)
    expect(listedIds).toEqual([
      active.id,
      completed[2]?.id ?? '',
      completed[3]?.id ?? '',
    ])

    const evictedRes = await handleAgentRequest(
      new Request(
        `https://cf.example/_hermitbox/processes/${completed[0]?.id}`,
      ),
      runtime,
      registry,
    )
    expect(evictedRes.status).toBe(StatusCodes.NOT_FOUND)
    expect(registry.getIdempotent('done-0')).toBeUndefined()
    expect(registry.getIdempotent('done-1')).toBeUndefined()

    const activeReplay = await startProc(['hold'], 'keep-running')
    expect(activeReplay.id).toBe(active.id)
    const retainedReplay = await startProc(['echo', 'item-2'], 'done-2')
    expect(retainedReplay.id).toBe(completed[2]?.id)
    const retiredReuse = await startProc(
      ['echo', 'fresh-after-evict'],
      'done-0',
    )
    expect(retiredReuse.id).not.toBe(completed[0]?.id)

    releaseRunning()
    await registry.get(active.id)?.promise
    await registry.get(retiredReuse.id)?.promise
  })

  test('bounds completed processes to the default 8 MiB capture budget', async () => {
    const registry = new ProcessRegistry()
    const oneMib = new Uint8Array(SDK_DEFAULTS.captureBytes).fill(65)
    let nextPid = 500
    const runtime = {
      exec: async () => ({
        code: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 1,
      }),
      spawn: async (req: {
        onOutput?: (chunk: { stream: 'stdout'; bytes: Uint8Array }) => void
      }) => {
        req.onOutput?.({ stream: 'stdout', bytes: oneMib })
        return {
          pid: nextPid++,
          signal: async () => undefined,
          promise: Promise.resolve({
            code: 0,
            stdout: '',
            stderr: '',
            timedOut: false,
            killed: false,
            durationMs: 1,
          }),
        }
      },
      files: noopFiles,
    }

    const ids: string[] = []
    for (let i = 0; i < 12; i += 1) {
      const startRes = await handleAgentRequest(
        new Request('https://cf.example/_hermitbox/processes', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `mib-${i}`,
          },
          body: JSON.stringify({ command: ['emit', String(i)] }),
        }),
        runtime,
        registry,
      )
      expect(startRes.status).toBe(StatusCodes.OK)
      const started = (await startRes.json()) as { id: string }
      ids.push(started.id)
      const waitRes = await handleAgentRequest(
        new Request(
          `https://cf.example/_hermitbox/processes/${started.id}/wait`,
        ),
        runtime,
        registry,
      )
      expect(waitRes.status).toBe(StatusCodes.OK)
    }

    expect(registry.retainedCompletedBytes()).toBe(
      8 * SDK_DEFAULTS.captureBytes,
    )
    expect(registry.list().map((item) => item.id)).toEqual(ids.slice(4))
    for (let i = 0; i < 4; i += 1) {
      expect(registry.get(ids[i] ?? '')).toBeUndefined()
      expect(registry.getIdempotent(`mib-${i}`)).toBeUndefined()
    }
    expect(registry.getIdempotent('mib-4')?.procId).toBe(ids[4])
  })

  test('retires completed processes after retainCompletedMs expires', async () => {
    let clockMs = 1_000_000
    const registry = new ProcessRegistry({
      retainCompletedMs: 5 * SDK_DEFAULTS.secondMs,
      now: () => clockMs,
    })
    const runtime = {
      exec: async () => ({
        code: 0,
        stdout: 'cached-output',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 1,
      }),
      files: noopFiles,
    }

    const startRes = await handleAgentRequest(
      new Request('https://cf.example/_hermitbox/processes', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'ttl-key',
        },
        body: JSON.stringify({ command: ['echo', 'hi'] }),
      }),
      runtime,
      registry,
    )
    const started = (await startRes.json()) as { id: string }
    await handleAgentRequest(
      new Request(`https://cf.example/_hermitbox/processes/${started.id}/wait`),
      runtime,
      registry,
    )

    clockMs += 4 * SDK_DEFAULTS.secondMs
    expect(registry.get(started.id)).toBeDefined()
    expect(registry.getIdempotent('ttl-key')?.procId).toBe(started.id)

    clockMs += SDK_DEFAULTS.secondMs
    expect(registry.get(started.id)).toBeUndefined()
    expect(registry.getIdempotent('ttl-key')).toBeUndefined()
    expect(registry.retainedCompletedBytes()).toBe(0)
  })
})
