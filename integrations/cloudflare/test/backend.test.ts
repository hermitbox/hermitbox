// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `CloudflareContainerBackend` resource sizing, declared image
 * resolution, egress policy translation, and generation-fenced lifecycle calls.
 * Does not exercise live Cloudflare Workers or network sockets.
 */

import { describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  backendErrorFromRpc,
  CloudflareContainerBackend,
  type CloudflareContainerHost,
  type CloudflareInstanceRuntime,
  ContainerBackendError,
  type ContainerInspection,
  type ContainerSnapshotRecord,
  type ControlStore,
  cloudflareEgressPolicy,
  handleControlRequest,
  ProcessRegistry,
  reapExpiredSandboxes,
  resolveCloudflareImage,
  type StoredSandbox,
  selectCloudflareInstance,
  validateCloudflareSpec,
  withBackendErrors,
} from '../src/index.ts'

function createFakeHost(): {
  host: CloudflareContainerHost
  instances: Map<string, ContainerInspection>
  deletedSnapshots: string[]
  events: string[]
} {
  const instances = new Map<string, ContainerInspection>()
  const snapshots = new Map<string, ContainerSnapshotRecord>()
  const deletedSnapshots: string[] = []
  const events: string[] = []

  const runtimeFor = (id: string): CloudflareInstanceRuntime => ({
    readRecord: async () => instances.get(id) ?? null,
    startWithGeneration: async (generation, config) => {
      events.push(`start:${id}:gen=${generation}:${config.instanceType}`)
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
      instances.set(id, rec)
      return rec
    },
    endpoint: async (port) => ({
      port,
      host: `${id}-${port}.cf.test`,
      url: `https://${id}-${port}.cf.test`,
      protocol: 'https',
    }),
    waitForPorts: async (ports) => {
      events.push(`wait:${id}:${ports.join(',')}`)
    },
    signal: async (sig) => {
      events.push(`signal:${id}:${sig}`)
      const existing = instances.get(id)
      if (existing) instances.set(id, { ...existing, state: 'stopped' })
    },
    sleep: async () => {
      events.push(`sleep:${id}`)
      const existing = instances.get(id)
      if (existing) instances.set(id, { ...existing, state: 'sleeping' })
    },
    wake: async () => {
      events.push(`wake:${id}`)
      const existing = instances.get(id)
      if (!existing) throw new Error('missing')
      const next: ContainerInspection = { ...existing, state: 'running' }
      instances.set(id, next)
      return next
    },
    destroy: async () => {
      events.push(`destroy:${id}`)
      instances.delete(id)
    },
    exec: async (req) => ({
      code: 0,
      stdout:
        typeof req.command === 'string' ? req.command : req.command.join(' '),
      stderr: '',
      timedOut: false,
      killed: false,
      durationMs: 3,
    }),
    logs: async () => `logs:${id}`,
    setInactivityTimeout: async (secs) => {
      events.push(`idle:${id}:${secs}`)
    },
    snapshot: async () => {
      const snap: ContainerSnapshotRecord = {
        id: `snap-${snapshots.size + 1}`,
        sizeBytes: 512,
        at: new Date().toISOString(),
        dir: '/data',
      }
      snapshots.set(snap.id, snap)
      return snap
    },
    restore: async (_sandboxId, snapshotId) => {
      if (!snapshots.has(snapshotId)) {
        throw new ContainerBackendError('not_found', 'missing snapshot')
      }
      events.push(`restore:${id}:${snapshotId}`)
    },
  })

  return {
    instances,
    deletedSnapshots,
    events,
    host: {
      declaredImages: () => ({
        default: 'registry.cloudflare.com/acc/hermitbox-node:24',
        python: 'registry.cloudflare.com/acc/hermitbox-python:3.12',
      }),
      imageAliases: {
        'node:24-bookworm-slim': 'default',
        'python:3.12-slim': 'python',
      },
      instance: runtimeFor,
      deleteSnapshot: async (snapshotId) => {
        deletedSnapshots.push(snapshotId)
        return snapshots.delete(snapshotId)
      },
    },
  }
}

describe('CloudflareContainerBackend', () => {
  test('selects smallest Cloudflare instance fitting resources and refuses overflow or cpuWeight', () => {
    expect(selectCloudflareInstance().name).toBe('lite')
    expect(selectCloudflareInstance(undefined, 1).name).toBe('basic')
    expect(selectCloudflareInstance({ memoryMb: 3000 }).name).toBe('standard-1')
    expect(selectCloudflareInstance({ cpuMillis: 4000 }).name).toBe(
      'standard-4',
    )
    expect(() => selectCloudflareInstance({ cpuWeight: 512 })).toThrow(
      /cpuWeight/,
    )
    expect(() => selectCloudflareInstance({ memoryMb: 16384 })).toThrow(
      /standard-4/,
    )
  })

  test('resolves declared images and aliases and refuses undeclared OCI images', () => {
    const declared = {
      default: 'registry.cloudflare.com/a/node:1',
      python: 'registry.cloudflare.com/a/py:1',
    }
    expect(resolveCloudflareImage(undefined, declared).imageKey).toBe('default')
    expect(
      resolveCloudflareImage('python:3.12', declared, {
        'python:3.12': 'python',
      }).imageKey,
    ).toBe('python')
    expect(() => resolveCloudflareImage('alpine:latest', declared)).toThrow(
      /pre-built/,
    )
  })

  test('translates egress policies and enforces CIDR rejection', () => {
    expect(cloudflareEgressPolicy('none')).toEqual({
      enableInternet: false,
      allowedHosts: [],
      deniedHosts: [],
      interceptHttps: false,
      hostFirewall: true,
    })
    expect(
      cloudflareEgressPolicy('internet', { allow: ['registry.npmjs.org'] }),
    ).toEqual({
      enableInternet: false,
      allowedHosts: ['registry.npmjs.org'],
      deniedHosts: [],
      interceptHttps: true,
      hostFirewall: true,
    })
    expect(cloudflareEgressPolicy('internet', { allow: [] })).toEqual({
      enableInternet: false,
      allowedHosts: [],
      deniedHosts: [],
      interceptHttps: false,
      hostFirewall: true,
    })
    expect(
      cloudflareEgressPolicy('internet', {
        allow: [],
        deny: ['blocked.example'],
      }),
    ).toEqual({
      enableInternet: false,
      allowedHosts: [],
      deniedHosts: ['blocked.example'],
      interceptHttps: false,
      hostFirewall: true,
    })
    expect(cloudflareEgressPolicy('none', { allow: [] })).toEqual({
      enableInternet: false,
      allowedHosts: [],
      deniedHosts: [],
      interceptHttps: false,
      hostFirewall: true,
    })
    expect(cloudflareEgressPolicy('internet')).toEqual({
      enableInternet: true,
      allowedHosts: undefined,
      deniedHosts: undefined,
      interceptHttps: false,
      hostFirewall: false,
    })
    expect(() =>
      cloudflareEgressPolicy('internet', { deny: ['192.0.2.1'] }),
    ).toThrow(/192\.0\.2\.1/)
  })

  test('drives start, inspect, address, exec, logs, snapshots, sleep, wake, and generation fencing', async () => {
    const fake = createFakeHost()
    const backend = new CloudflareContainerBackend(fake.host)

    const handle = await backend.start({
      id: 'box-1',
      generation: 1,
      isolation: 'container',
      image: 'node:24-bookworm-slim',
      ports: [{ name: 'web', port: 8787, audience: 'public' }],
      egress: { allow: ['registry.npmjs.org'] },
      units: 1,
    })

    expect(handle.backend).toEqual({ engine: 'cloudflare', rootless: true })
    expect(handle.guarantees['host-firewall']).toBe(true)
    expect(handle.guarantees['own-kernel']).toBe(false)
    expect(handle.endpoints[8787]?.url).toBe('https://box-1-8787.cf.test')

    const addr = await backend.address('box-1', 8787)
    expect(addr.port).toBe(8787)

    const exec = await backend.exec('box-1', { command: ['echo', 'ok'] })
    expect(exec.stdout).toBe('echo ok')
    expect(await backend.logs('box-1')).toBe('logs:box-1')

    await backend.setInactivityTimeout('box-1', 120)
    const snap = await backend.snapshot('box-1')
    expect(snap.id).toBe('snap-1')

    await expect(backend.sleep('box-1', 99)).rejects.toThrow(/fenced/)
    await expect(
      backend.start({
        id: 'box-1',
        generation: 0,
        isolation: 'container',
      }),
    ).rejects.toThrow(/fenced/)

    await backend.sleep('box-1', 1)
    expect((await backend.inspect('box-1'))?.state).toBe('sleeping')
    await expect(
      backend.exec('box-1', { command: ['echo', 'nope'] }),
    ).rejects.toThrow(/sleeping/)

    const woke = await backend.wake('box-1', 1)
    expect(woke.state).toBe('running')

    await backend.restore('box-1', snap.id, 1)
    expect(await backend.deleteSnapshot(snap.id)).toBe(true)
    expect(fake.deletedSnapshots).toEqual(['snap-1'])

    await backend.signal('box-1', 'SIGTERM', 1)
    expect((await backend.inspect('box-1'))?.state).toBe('stopped')

    await expect(backend.destroy('box-1', 2)).rejects.toThrow(/fenced/)
    await backend.destroy('box-1', 1)
    expect(await backend.inspect('box-1')).toBeNull()
  })

  test('preserves requested image on snapshot starts across multiple declared images', () => {
    const declared = {
      default: 'registry.cloudflare.com/test/node:24',
      node: 'registry.cloudflare.com/test/node:24',
      python: 'registry.cloudflare.com/test/python:3.12',
    }
    const resolved = validateCloudflareSpec(
      {
        id: 'fork-1',
        generation: 1,
        isolation: 'container',
        image: 'python',
        entrypoint: ['python3', 'app.py'],
        snapshotId: 'snap-1',
      },
      declared,
    )
    expect(resolved.image.imageKey).toBe('python')
    expect(resolved.image.imageRef).toBe(
      'registry.cloudflare.com/test/python:3.12',
    )

    expect(() =>
      validateCloudflareSpec(
        {
          id: 'fork-missing-entrypoint',
          generation: 1,
          isolation: 'container',
          image: 'python',
          snapshotId: 'snap-1',
        },
        declared,
      ),
    ).toThrow(/explicit entrypoint/)

    expect(() =>
      validateCloudflareSpec(
        {
          id: 'fork-2',
          generation: 1,
          isolation: 'container',
          image: 'missing:latest',
          entrypoint: ['node', 'app.js'],
          snapshotId: 'snap-1',
        },
        declared,
      ),
    ).toThrow(/pre-built/)
  })

  test('preserves or reconciles expired control records when destroy is generation-fenced', async () => {
    const buildHarness = (
      mode: 'persist-fence' | 'retry-succeeds' | 'extended',
    ) => {
      const nowMs = 2_000_000
      const sandboxes = new Map<string, StoredSandbox>()
      const fake = createFakeHost()
      const record: StoredSandbox = {
        id: 'exp-1',
        project: 'default',
        generation: 1,
        name: 'expiring-box',
        spec: {
          id: 'exp-1',
          generation: 1,
          isolation: 'container',
          image: 'default',
        },
        state: 'running',
        guarantees: {
          'memory-limit': true,
          'cpu-limit': true,
          'private-network': true,
          'private-pids': true,
          'host-firewall': false,
          'own-kernel': false,
          'memory-sleep': false,
          'separate-users': false,
          'browser-sandbox': false,
        },
        ttl: 60,
        createdAt: new Date(nowMs - 120_000).toISOString(),
        updatedAt: new Date(nowMs - 120_000).toISOString(),
        expiresAt: new Date(nowMs - 1_000).toISOString(),
      }
      sandboxes.set(record.id, record)

      let liveGen = 2
      fake.instances.set(record.id, {
        id: record.id,
        generation: liveGen,
        state: 'running',
        backend: { engine: 'cloudflare', rootless: true },
        isolation: 'container',
        guarantees: record.guarantees,
        image: 'registry.cloudflare.com/acc/hermitbox-node:24',
      })
      const baseInstance = fake.host.instance.bind(fake.host)
      const host: CloudflareContainerHost = {
        ...fake.host,
        instance: (id) => {
          const rt = baseInstance(id)
          return {
            ...rt,
            readRecord: async () => {
              const cur = fake.instances.get(id)
              return cur ? { ...cur, generation: liveGen } : null
            },
            destroy: async (expectedGen) => {
              if (mode === 'extended') {
                const stored = sandboxes.get(id)
                if (stored) {
                  sandboxes.set(id, {
                    ...stored,
                    generation: 2,
                    expiresAt: new Date(nowMs + 30_000).toISOString(),
                  })
                }
                throw new ContainerBackendError('generation_fenced', 'fenced')
              }
              if (expectedGen !== liveGen) {
                throw new ContainerBackendError('generation_fenced', 'fenced')
              }
              if (mode === 'persist-fence') {
                liveGen += 1
                throw new ContainerBackendError('generation_fenced', 'raced')
              }
              await rt.destroy(expectedGen)
            },
          }
        },
      }
      const store: ControlStore = {
        getSandbox: async (id) => sandboxes.get(id) ?? null,
        findSandboxByName: async (proj, name) =>
          [...sandboxes.values()].find(
            (s) => s.project === proj && s.name === name,
          ) ?? null,
        listSandboxes: async (proj) =>
          [...sandboxes.values()].filter((s) => s.project === proj),
        listAllSandboxes: async () => [...sandboxes.values()],
        putSandbox: async (rec) => {
          sandboxes.set(rec.id, rec)
        },
        deleteSandbox: async (id) => sandboxes.delete(id),
        getSnapshot: async () => null,
        listSnapshots: async () => [],
        putSnapshot: async () => undefined,
        deleteSnapshot: async () => false,
        getIdempotent: async () => null,
        putIdempotent: async () => undefined,
      }
      return {
        nowMs,
        sandboxes,
        store,
        backend: new CloudflareContainerBackend(host),
      }
    }

    const persistent = buildHarness('persist-fence')
    const retryAt = await reapExpiredSandboxes(
      persistent.store,
      persistent.backend,
      persistent.nowMs,
    )
    expect(retryAt).toBe(persistent.nowMs + SDK_DEFAULTS.secondMs)
    expect(persistent.sandboxes.get('exp-1')?.generation).toBe(3)
    const listRes = await handleControlRequest(
      new Request('https://cf.example/v1/sandboxes', {
        headers: { authorization: 'Bearer k' },
      }),
      {
        apiKey: 'k',
        tokenSecret: 's',
        backend: persistent.backend,
        store: persistent.store,
      },
    )
    expect(listRes.status).toBe(StatusCodes.OK)
    const listed = (await listRes.json()) as {
      sandboxes: Array<{ id: string }>
    }
    expect(listed.sandboxes.map((s) => s.id)).toEqual(['exp-1'])

    const recovered = buildHarness('retry-succeeds')
    const afterRetry = await reapExpiredSandboxes(
      recovered.store,
      recovered.backend,
      recovered.nowMs,
    )
    expect(afterRetry).toBeNull()
    expect(recovered.sandboxes.has('exp-1')).toBe(false)

    const extended = buildHarness('extended')
    const nextExt = await reapExpiredSandboxes(
      extended.store,
      extended.backend,
      extended.nowMs,
    )
    expect(nextExt).toBe(extended.nowMs + 30_000)
    expect(extended.sandboxes.get('exp-1')?.generation).toBe(2)
  })

  test('refuses HTTP snapshot forks without an explicit entrypoint', async () => {
    const fake = createFakeHost()
    const sandboxes = new Map<string, StoredSandbox>()
    const snapshots = new Map<
      string,
      {
        id: string
        sandbox: string
        project: string
        sizeBytes: number
        at: string
        spec: StoredSandbox['spec']
      }
    >()
    snapshots.set('snap-no-entry', {
      id: 'snap-no-entry',
      sandbox: 'sb-donor',
      project: 'default',
      sizeBytes: 128,
      at: new Date().toISOString(),
      spec: {
        id: 'sb-donor',
        generation: 1,
        isolation: 'container',
        image: 'default',
      },
    })
    const store: ControlStore = {
      getSandbox: async (id) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async () => [...sandboxes.values()],
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (id) => sandboxes.delete(id),
      getSnapshot: async (id) => snapshots.get(id) ?? null,
      listSnapshots: async () => [...snapshots.values()],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const backend = new CloudflareContainerBackend(fake.host)
    const res = await handleControlRequest(
      new Request('https://cf.example/v1/sandboxes', {
        method: 'POST',
        headers: {
          authorization: 'Bearer k',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ snapshot: 'snap-no-entry' }),
      }),
      { apiKey: 'k', tokenSecret: 's', backend, store },
    )
    expect(res.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const err = (await res.json()) as {
      error: { code: string; details?: { missing?: string } }
    }
    expect(err.error.code).toBe('unsupported_capability')
    expect(err.error.details?.missing).toBe('entrypoint')
    expect(fake.instances.size).toBe(0)
  })

  test('guards reconcileRuntimeState writes against concurrent network updates, lifetime extensions, and deletions', async () => {
    const fake = createFakeHost()
    const sandboxes = new Map<string, StoredSandbox>()
    let releaseInspect: (() => void) | undefined
    let enteredInspect: (() => void) | undefined
    let interceptId: string | undefined
    let interceptSnapshot: {
      generation: number
      state: 'running' | 'stopped'
    } = {
      generation: 1,
      state: 'stopped',
    }
    const baseInstance = fake.host.instance.bind(fake.host)
    const host: CloudflareContainerHost = {
      ...fake.host,
      instance: (id) => {
        const rt = baseInstance(id)
        return {
          ...rt,
          readRecord: async () => {
            if (interceptId === id && enteredInspect) {
              const notify = enteredInspect
              enteredInspect = undefined
              notify()
              await new Promise<void>((resolve) => {
                releaseInspect = resolve
              })
              return {
                id,
                generation: interceptSnapshot.generation,
                state: interceptSnapshot.state,
                backend: { engine: 'cloudflare', rootless: true },
                isolation: 'container',
                guarantees: {
                  'memory-limit': true,
                  'cpu-limit': true,
                  'private-network': true,
                  'private-pids': true,
                  'host-firewall': false,
                  'own-kernel': false,
                  'memory-sleep': false,
                  'separate-users': false,
                  'browser-sandbox': false,
                },
                image: 'registry.cloudflare.com/acc/hermitbox-node:24',
              }
            }
            return rt.readRecord()
          },
        }
      },
    }
    const store: ControlStore = {
      getSandbox: async (id) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async (proj) =>
        [...sandboxes.values()].filter((s) => s.project === proj),
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (id) => sandboxes.delete(id),
      getSnapshot: async () => null,
      listSnapshots: async () => [],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const backend = new CloudflareContainerBackend(host)
    const call = (
      method: 'GET' | 'POST' | 'DELETE',
      path: string,
      body?: unknown,
    ) =>
      handleControlRequest(
        new Request(`https://cf.example${path}`, {
          method,
          headers: {
            authorization: 'Bearer k',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        { apiKey: 'k', tokenSecret: 's', backend, store },
      )

    const createRes = await call('POST', '/v1/sandboxes', {
      image: 'node:24-bookworm-slim',
    })
    expect(createRes.status).toBe(StatusCodes.CREATED)
    const created = (await createRes.json()) as { id: string; network: string }
    expect(created.network).toBe('internet')

    interceptId = created.id
    interceptSnapshot = { generation: 1, state: 'stopped' }
    const inspectStarted1 = new Promise<void>((resolve) => {
      enteredInspect = resolve
    })
    const staleGet = call('GET', `/v1/sandboxes/${created.id}`)
    await inspectStarted1
    const netRes = await call('POST', `/v1/sandboxes/${created.id}/network`, {
      network: 'none',
    })
    expect(netRes.status).toBe(StatusCodes.OK)
    expect(await netRes.json()).toMatchObject({ network: 'none' })
    releaseInspect?.()
    const getAfterNet = await staleGet
    expect(getAfterNet.status).toBe(StatusCodes.OK)
    expect(sandboxes.get(created.id)?.generation).toBe(2)
    expect(sandboxes.get(created.id)?.spec.network).toBe('none')

    interceptSnapshot = { generation: 2, state: 'stopped' }
    const inspectStarted2 = new Promise<void>((resolve) => {
      enteredInspect = resolve
    })
    const staleList = call('GET', '/v1/sandboxes')
    await inspectStarted2
    const lifeRes = await call('POST', `/v1/sandboxes/${created.id}/lifetime`, {
      ttl: 600,
    })
    expect(lifeRes.status).toBe(StatusCodes.OK)
    const extendedView = (await lifeRes.json()) as { expiresAt: string }
    releaseInspect?.()
    const listAfterLife = await staleList
    expect(listAfterLife.status).toBe(StatusCodes.OK)
    expect(sandboxes.get(created.id)?.expiresAt).toBe(extendedView.expiresAt)
    expect(sandboxes.get(created.id)?.state).toBe('stopped')
    expect(sandboxes.get(created.id)?.spec.network).toBe('none')

    interceptSnapshot = { generation: 2, state: 'running' }
    const inspectStarted3 = new Promise<void>((resolve) => {
      enteredInspect = resolve
    })
    const staleGetDel = call('GET', `/v1/sandboxes/${created.id}`)
    await inspectStarted3
    interceptId = undefined
    const delRes = await call('DELETE', `/v1/sandboxes/${created.id}`)
    expect(delRes.status).toBe(StatusCodes.OK)
    releaseInspect?.()
    const getAfterDel = await staleGetDel
    expect(getAfterDel.status).toBe(StatusCodes.NOT_FOUND)
    expect(sandboxes.has(created.id)).toBe(false)
  })
})

describe('Cloudflare control mutation serialization and stopped network policy', () => {
  test('preserves stopped state on /network, refuses sleeping sandboxes, and keeps saved egress for subsequent start', async () => {
    const fake = createFakeHost()
    const sandboxes = new Map<string, StoredSandbox>()
    const startedEgress: Array<{
      generation: number
      enableInternet: boolean
      allowedHosts?: string[]
      hostFirewall: boolean
    }> = []
    const baseInstance = fake.host.instance.bind(fake.host)
    const host: CloudflareContainerHost = {
      ...fake.host,
      instance: (id) => {
        const rt = baseInstance(id)
        return {
          ...rt,
          startWithGeneration: async (generation, config) => {
            startedEgress.push({
              generation,
              enableInternet: config.egress.enableInternet,
              allowedHosts: config.egress.allowedHosts,
              hostFirewall: config.egress.hostFirewall,
            })
            return rt.startWithGeneration(generation, config)
          },
        }
      },
    }
    const store: ControlStore = {
      getSandbox: async (id) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async (proj) =>
        [...sandboxes.values()].filter((s) => s.project === proj),
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (id) => sandboxes.delete(id),
      getSnapshot: async () => null,
      listSnapshots: async () => [],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const backend = new CloudflareContainerBackend(host)
    const call = (method: 'GET' | 'POST', path: string, body?: unknown) =>
      handleControlRequest(
        new Request(`https://cf.example${path}`, {
          method,
          headers: {
            authorization: 'Bearer k',
            ...(body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        { apiKey: 'k', tokenSecret: 's', backend, store },
      )

    const createRes = await call('POST', '/v1/sandboxes', {
      image: 'node:24-bookworm-slim',
      egress: { allow: ['registry.npmjs.org'] },
      start: false,
    })
    expect(createRes.status).toBe(StatusCodes.CREATED)
    const box = (await createRes.json()) as { id: string; state: string }
    expect(box.state).toBe('stopped')
    expect(startedEgress).toEqual([])

    const netOffRes = await call('POST', `/v1/sandboxes/${box.id}/network`, {
      network: 'none',
    })
    expect(netOffRes.status).toBe(StatusCodes.OK)
    const netOffView = (await netOffRes.json()) as {
      state: string
      guarantees?: Record<string, boolean>
    }
    expect(netOffView.state).toBe('stopped')
    expect(netOffView.guarantees?.['host-firewall']).toBe(true)
    expect(startedEgress).toEqual([])

    const firstStart = await call('POST', `/v1/sandboxes/${box.id}/start`, {})
    expect(firstStart.status).toBe(StatusCodes.OK)
    expect(startedEgress).toEqual([
      {
        generation: 2,
        enableInternet: false,
        allowedHosts: [],
        hostFirewall: true,
      },
    ])

    expect(
      (await call('POST', `/v1/sandboxes/${box.id}/sleep`, {})).status,
    ).toBe(StatusCodes.OK)
    const sleepingNet = await call('POST', `/v1/sandboxes/${box.id}/network`, {
      network: 'internet',
    })
    expect(sleepingNet.status).toBe(StatusCodes.CONFLICT)
    expect(
      ((await sleepingNet.json()) as { error: { code: string } }).error.code,
    ).toBe('not_running')

    expect(
      (await call('POST', `/v1/sandboxes/${box.id}/stop`, {})).status,
    ).toBe(StatusCodes.OK)
    const stoppedNet = await call('POST', `/v1/sandboxes/${box.id}/network`, {
      network: 'internet',
    })
    expect(stoppedNet.status).toBe(StatusCodes.OK)
    expect(((await stoppedNet.json()) as { state: string }).state).toBe(
      'stopped',
    )
    expect(startedEgress.length).toBe(1)

    expect(
      (await call('POST', `/v1/sandboxes/${box.id}/start`, {})).status,
    ).toBe(StatusCodes.OK)
    expect(startedEgress.at(-1)).toEqual({
      generation: 3,
      enableInternet: false,
      allowedHosts: ['registry.npmjs.org'],
      hostFirewall: true,
    })
  })

  test('serializes concurrent /network and /lifetime mutations and preserves out-of-band lifetime updates', async () => {
    const fake = createFakeHost()
    const sandboxes = new Map<string, StoredSandbox>()
    let holdNetworkBoot = true
    let enteredBoot: (() => void) | undefined
    let releaseBoot: (() => void) | undefined
    const baseInstance = fake.host.instance.bind(fake.host)
    const host: CloudflareContainerHost = {
      ...fake.host,
      instance: (id) => {
        const rt = baseInstance(id)
        return {
          ...rt,
          startWithGeneration: async (generation, config) => {
            if (generation === 2 && holdNetworkBoot) {
              enteredBoot?.()
              await new Promise<void>((resolve) => {
                releaseBoot = resolve
              })
            }
            return rt.startWithGeneration(generation, config)
          },
        }
      },
    }
    const store: ControlStore = {
      getSandbox: async (id) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async (proj) =>
        [...sandboxes.values()].filter((s) => s.project === proj),
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (id) => sandboxes.delete(id),
      getSnapshot: async () => null,
      listSnapshots: async () => [],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const backend = new CloudflareContainerBackend(host)
    const call = (method: 'GET' | 'POST', path: string, body?: unknown) =>
      handleControlRequest(
        new Request(`https://cf.example${path}`, {
          method,
          headers: {
            authorization: 'Bearer k',
            ...(body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        { apiKey: 'k', tokenSecret: 's', backend, store },
      )

    const createRes = await call('POST', '/v1/sandboxes', {
      image: 'node:24-bookworm-slim',
      ttl: 60,
    })
    expect(createRes.status).toBe(StatusCodes.CREATED)
    const created = (await createRes.json()) as {
      id: string
      expiresAt: string
    }

    const bootEntered = new Promise<void>((resolve) => {
      enteredBoot = resolve
    })
    const netReq = call('POST', `/v1/sandboxes/${created.id}/network`, {
      network: 'none',
    })
    await bootEntered
    const lifeReq = call('POST', `/v1/sandboxes/${created.id}/lifetime`, {
      ttl: 3600,
    })

    // Also test out-of-band expiresAt updates during backend.start are preserved when /network commits.
    const outOfBandExpiry = new Date(Date.now() + 7200_000).toISOString()
    const beforeCommit = sandboxes.get(created.id)
    if (beforeCommit) {
      sandboxes.set(created.id, { ...beforeCommit, expiresAt: outOfBandExpiry })
    }

    releaseBoot?.()
    const [netRes, lifeRes] = await Promise.all([netReq, lifeReq])
    expect(netRes.status).toBe(StatusCodes.OK)
    expect(lifeRes.status).toBe(StatusCodes.OK)
    const lifeView = (await lifeRes.json()) as { expiresAt: string }
    const saved = sandboxes.get(created.id)
    expect(saved?.generation).toBe(2)
    expect(saved?.spec.network).toBe('none')
    expect(saved?.expiresAt).toBe(lifeView.expiresAt)
    expect(Date.parse(saved?.expiresAt ?? '')).toBeGreaterThan(
      Date.parse(created.expiresAt),
    )

    holdNetworkBoot = false
    let netBoot2Entered: (() => void) | undefined
    const boot2Promise = new Promise<void>((resolve) => {
      netBoot2Entered = resolve
    })
    let releaseBoot2: (() => void) | undefined
    const origStart = host.instance.bind(host)
    host.instance = (id) => {
      const rt = origStart(id)
      return {
        ...rt,
        startWithGeneration: async (generation, config) => {
          netBoot2Entered?.()
          await new Promise<void>((resolve) => {
            releaseBoot2 = resolve
          })
          return rt.startWithGeneration(generation, config)
        },
      }
    }
    const net2Req = call('POST', `/v1/sandboxes/${created.id}/network`, {
      network: 'internet',
    })
    await boot2Promise
    const currentBeforeCommit = sandboxes.get(created.id)
    if (currentBeforeCommit) {
      sandboxes.set(created.id, {
        ...currentBeforeCommit,
        expiresAt: outOfBandExpiry,
      })
    }
    releaseBoot2?.()
    const net2Res = await net2Req
    expect(net2Res.status).toBe(StatusCodes.OK)
    expect(sandboxes.get(created.id)?.expiresAt).toBe(outOfBandExpiry)
    expect(sandboxes.get(created.id)?.spec.network).toBe('internet')
  })

  test('re-reads expiration deadline inside sandbox lock so reaping does not delete concurrently extended sandboxes', async () => {
    const fake = createFakeHost()
    const sandboxes = new Map<string, StoredSandbox>()
    let destroyCount = 0
    let enteredIdle: (() => void) | undefined
    let releaseIdle: (() => void) | undefined
    const baseInstance = fake.host.instance.bind(fake.host)
    const host: CloudflareContainerHost = {
      ...fake.host,
      instance: (id) => {
        const rt = baseInstance(id)
        return {
          ...rt,
          setInactivityTimeout: async (secs) => {
            if (secs === 300 && enteredIdle) {
              const notify = enteredIdle
              enteredIdle = undefined
              notify()
              await new Promise<void>((resolve) => {
                releaseIdle = resolve
              })
            }
            return rt.setInactivityTimeout(secs)
          },
          destroy: async (gen) => {
            destroyCount += 1
            return rt.destroy(gen)
          },
        }
      },
    }
    const store: ControlStore = {
      getSandbox: async (id) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async (proj) =>
        [...sandboxes.values()].filter((s) => s.project === proj),
      listAllSandboxes: async () => [...sandboxes.values()],
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (id) => sandboxes.delete(id),
      getSnapshot: async () => null,
      listSnapshots: async () => [],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const backend = new CloudflareContainerBackend(host)
    const call = (method: 'GET' | 'POST', path: string, body?: unknown) =>
      handleControlRequest(
        new Request(`https://cf.example${path}`, {
          method,
          headers: {
            authorization: 'Bearer k',
            ...(body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        { apiKey: 'k', tokenSecret: 's', backend, store },
      )

    const createRes = await call('POST', '/v1/sandboxes', {
      image: 'node:24-bookworm-slim',
      ttl: 60,
    })
    expect(createRes.status).toBe(StatusCodes.CREATED)
    const box = (await createRes.json()) as { id: string }
    const existing = sandboxes.get(box.id)
    expect(existing).toBeDefined()
    if (existing) {
      sandboxes.set(box.id, {
        ...existing,
        expiresAt: new Date(Date.now() + 50).toISOString(),
      })
    }

    const idleEntered = new Promise<void>((resolve) => {
      enteredIdle = resolve
    })
    const lifePromise = call('POST', `/v1/sandboxes/${box.id}/lifetime`, {
      ttl: 3600,
      idle: 300,
    })
    await idleEntered

    await new Promise((resolve) => setTimeout(resolve, 70))
    const nowMs = Date.now()
    const reapPromise = reapExpiredSandboxes(store, backend, nowMs)
    const listPromise = call('GET', '/v1/sandboxes')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(destroyCount).toBe(0)

    releaseIdle?.()
    const [lifeRes, reapNext, listRes] = await Promise.all([
      lifePromise,
      reapPromise,
      listPromise,
    ])
    expect(lifeRes.status).toBe(StatusCodes.OK)
    expect(listRes.status).toBe(StatusCodes.OK)
    expect(destroyCount).toBe(0)
    expect(sandboxes.has(box.id)).toBe(true)
    const extendedView = (await lifeRes.json()) as { expiresAt: string }
    expect(sandboxes.get(box.id)?.expiresAt).toBe(extendedView.expiresAt)
    expect(reapNext).toBe(Date.parse(extendedView.expiresAt))
    const listed = (await listRes.json()) as {
      sandboxes: Array<{ id: string }>
    }
    expect(listed.sandboxes.map((s) => s.id)).toEqual([box.id])
  })

  test('copies only retained prefix bytes when output chunks exceed captureBytes', async () => {
    const registry = new ProcessRegistry()
    const entry = registry.start(['echo', 'big'], {}, async () => ({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      killed: false,
      durationMs: 1,
    }))
    const halfCap = Math.floor(SDK_DEFAULTS.captureBytes / 2)
    registry.pushChunk(entry, {
      stream: 'stdout',
      bytes: new Uint8Array(halfCap).fill(65),
    })
    const oversized = new Uint8Array(4 * SDK_DEFAULTS.captureBytes).fill(66)
    registry.pushChunk(entry, {
      stream: 'stdout',
      bytes: oversized,
    })

    const expectedSecondLen = SDK_DEFAULTS.captureBytes - halfCap
    expect(entry.capturedBytes).toBe(SDK_DEFAULTS.captureBytes)
    expect(entry.stdoutTruncated).toBe(true)
    expect(entry.chunks.length).toBe(2)
    expect(entry.chunks[0]?.bytes.byteLength).toBe(halfCap)
    expect(entry.chunks[0]?.bytes.buffer.byteLength).toBe(halfCap)
    expect(entry.chunks[1]?.bytes.byteLength).toBe(expectedSecondLen)
    expect(entry.chunks[1]?.bytes.buffer.byteLength).toBe(expectedSecondLen)
    const retainedBackingBytes = entry.chunks.reduce(
      (sum, item) => sum + item.bytes.buffer.byteLength,
      0,
    )
    expect(retainedBackingBytes).toBe(SDK_DEFAULTS.captureBytes)
    await entry.promise
  })

  test('persists idle updates on start: false sandboxes before first start and applies them when started', async () => {
    const fake = createFakeHost()
    const sandboxes = new Map<string, StoredSandbox>()
    const bootIdleValues: Array<number | undefined> = []
    const baseInstance = fake.host.instance.bind(fake.host)
    const host: CloudflareContainerHost = {
      ...fake.host,
      instance: (id) => {
        const rt = baseInstance(id)
        return {
          ...rt,
          startWithGeneration: async (generation, config) => {
            bootIdleValues.push(config.idleSeconds)
            return rt.startWithGeneration(generation, config)
          },
        }
      },
    }
    const store: ControlStore = {
      getSandbox: async (id) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async (proj) =>
        [...sandboxes.values()].filter((s) => s.project === proj),
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (id) => sandboxes.delete(id),
      getSnapshot: async () => null,
      listSnapshots: async () => [],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const backend = new CloudflareContainerBackend(host)
    const call = (path: string, body: unknown) =>
      handleControlRequest(
        new Request(`https://cf.example${path}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer k',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        { apiKey: 'k', tokenSecret: 's', backend, store },
      )

    const createRes = await call('/v1/sandboxes', {
      image: 'node:24-bookworm-slim',
      start: false,
    })
    expect(createRes.status).toBe(StatusCodes.CREATED)
    const box = (await createRes.json()) as { id: string }

    const idleRes = await call(`/v1/sandboxes/${box.id}/lifetime`, {
      idle: 180,
    })
    expect(idleRes.status).toBe(StatusCodes.OK)
    const updatedView = (await idleRes.json()) as { idle?: number }
    expect(updatedView.idle).toBe(180)
    expect(sandboxes.get(box.id)?.spec.idleSeconds).toBe(180)
    expect(fake.events).toEqual([])

    const startRes = await call(`/v1/sandboxes/${box.id}/start`, {})
    expect(startRes.status).toBe(StatusCodes.OK)
    expect(bootIdleValues).toEqual([180])

    const runningIdleRes = await call(`/v1/sandboxes/${box.id}/lifetime`, {
      idle: 420,
    })
    expect(runningIdleRes.status).toBe(StatusCodes.OK)
    expect(fake.events).toContain(`idle:${box.id}:420`)
  })
})

describe('backend errors across Durable Object RPC', () => {
  /** A `ContainerBackendError` as RPC delivers it: its name and own fields, not its class. */
  function overRpc(error: ContainerBackendError): Error {
    const delivered = new Error(error.message)
    return Object.assign(delivered, {
      name: error.name,
      code: error.code,
      missing: error.missing,
      remediation: error.remediation,
    })
  }

  test('turns a delivered backend error back into one, keeping its fields', () => {
    const sent = new ContainerBackendError(
      'backend_failed',
      'The sandbox did not sleep',
      'SNAPSHOTS',
      'Sleep it again',
    )
    const back = backendErrorFromRpc(overRpc(sent))
    expect(back).toBeInstanceOf(ContainerBackendError)
    expect(back).toMatchObject({
      code: 'backend_failed',
      message: 'The sandbox did not sleep',
      missing: 'SNAPSHOTS',
      remediation: 'Sleep it again',
    })
    const other = new TypeError('not ours')
    expect(backendErrorFromRpc(other)).toBe(other)
  })

  test('answers a sleep the Durable Object refused with its code over HTTP', async () => {
    const fake = createFakeHost()
    const host: CloudflareContainerHost = {
      ...fake.host,
      instance: (id) =>
        withBackendErrors({
          ...fake.host.instance(id),
          sleep: async () => {
            throw overRpc(
              new ContainerBackendError(
                'backend_failed',
                'The sandbox did not sleep: saving /data to R2 failed',
                'SNAPSHOTS',
              ),
            )
          },
        }),
    }
    const backend = new CloudflareContainerBackend(host)
    const sandboxes = new Map<string, StoredSandbox>()
    const store: ControlStore = {
      getSandbox: async (sandboxId) => sandboxes.get(sandboxId) ?? null,
      findSandboxByName: async () => null,
      listSandboxes: async () => [...sandboxes.values()],
      putSandbox: async (rec) => {
        sandboxes.set(rec.id, rec)
      },
      deleteSandbox: async (sandboxId) => sandboxes.delete(sandboxId),
      getSnapshot: async () => null,
      listSnapshots: async () => [],
      putSnapshot: async () => undefined,
      deleteSnapshot: async () => false,
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    }
    const call = (method: string, path: string, body?: unknown) =>
      handleControlRequest(
        new Request(`https://cf.test${path}`, {
          method,
          headers: {
            authorization: 'Bearer rpc-key',
            ...(body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        { apiKey: 'rpc-key', tokenSecret: 'rpc-secret', backend, store },
      )
    const created = await call('POST', '/v1/sandboxes', {
      image: 'node:24-bookworm-slim',
      entrypoint: ['sleep', '300'],
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id } = (await created.json()) as { id: string }
    const slept = await call('POST', `/v1/sandboxes/${id}/sleep`, {})
    expect(slept.status).toBe(StatusCodes.BAD_GATEWAY)
    expect(
      ((await slept.json()) as { error: { code: string } }).error.code,
    ).toBe('backend_failed')
  })
})
