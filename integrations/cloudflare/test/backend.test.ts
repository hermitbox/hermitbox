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
  CloudflareContainerBackend,
  type CloudflareContainerHost,
  type CloudflareInstanceRuntime,
  ContainerBackendError,
  type ContainerInspection,
  type ContainerSnapshotRecord,
  type ControlStore,
  cloudflareEgressPolicy,
  handleControlRequest,
  reapExpiredSandboxes,
  resolveCloudflareImage,
  type StoredSandbox,
  selectCloudflareInstance,
  validateCloudflareSpec,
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
          id: 'fork-2',
          generation: 1,
          isolation: 'container',
          image: 'missing:latest',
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
})
