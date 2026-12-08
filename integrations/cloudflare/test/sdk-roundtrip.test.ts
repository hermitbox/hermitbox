// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * In-memory SDK round-trip tests driving `Hermitbox` over `handleControlRequest`,
 * `handleAgentRequest`, and `CloudflareContainerBackend` (lifecycle, files,
 * snapshots, capability refusals, secrets handling, idempotency, and token epoch).
 * Does not deploy to or call live Cloudflare infrastructure.
 */

import { describe, expect, test } from 'bun:test'
import { Hermitbox, HermitboxError } from 'hermitbox'
import type { ContainerInspection } from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import {
  CloudflareContainerBackend,
  type CloudflareContainerBootConfig,
  type CloudflareContainerHost,
  type ControlStore,
  handleAgentRequest,
  handleControlRequest,
  ProcessRegistry,
  reapExpiredSandboxes,
  type StoredSandbox,
  type StoredSnapshot,
  sealSecrets,
  unsealSecrets,
  verifySandboxToken,
} from '../src/index.ts'

const API_KEY = 'hbx-test-project-key'
const TOKEN_SECRET = 'hbx-test-hmac-secret'

function createSimulatedCloudflare(): {
  fetch: typeof fetch
  sandboxes: Map<string, StoredSandbox>
  snapshots: Map<string, StoredSnapshot>
  liveEnvs: Map<string, Record<string, string> | undefined>
  bootConfigs: Map<string, CloudflareContainerBootConfig>
  inspections: Map<string, ContainerInspection>
  signalsReceived: Array<{ sandboxId: string; signal: string }>
  alarmSyncCount: () => number
  spawnCount: () => number
  backend: CloudflareContainerBackend
  store: ControlStore
} {
  const inspections = new Map<string, ContainerInspection>()
  const registries = new Map<string, ProcessRegistry>()
  const filesBySandbox = new Map<string, Map<string, Uint8Array>>()
  const snapshotData = new Map<string, Map<string, Uint8Array>>()
  const sandboxes = new Map<string, StoredSandbox>()
  const snapshots = new Map<string, StoredSnapshot>()
  const liveEnvs = new Map<string, Record<string, string> | undefined>()
  const bootConfigs = new Map<string, CloudflareContainerBootConfig>()
  const sealedMetaSecrets = new Map<string, string>()
  const signalsReceived: Array<{ sandboxId: string; signal: string }> = []
  let alarmSyncs = 0
  let spawns = 0
  const idempotent = new Map<
    string,
    Awaited<ReturnType<ControlStore['getIdempotent']>>
  >()

  const filesOf = (id: string) => {
    let map = filesBySandbox.get(id)
    if (!map) {
      map = new Map()
      filesBySandbox.set(id, map)
    }
    return map
  }

  const registryOf = (id: string) => {
    let reg = registries.get(id)
    if (!reg) {
      reg = new ProcessRegistry()
      registries.set(id, reg)
    }
    return reg
  }

  const host: CloudflareContainerHost = {
    declaredImages: () => ({
      default: 'registry.cloudflare.com/test/node:24',
      node: 'registry.cloudflare.com/test/node:24',
      python: 'registry.cloudflare.com/test/python:3.12',
    }),
    instance: (id) => ({
      readRecord: async () => inspections.get(id) ?? null,
      startWithGeneration: async (generation, config) => {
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
        bootConfigs.set(id, config)
        if (config.secrets && Object.keys(config.secrets).length > 0) {
          sealedMetaSecrets.set(
            id,
            await sealSecrets(TOKEN_SECRET, id, config.secrets),
          )
        }
        liveEnvs.set(
          id,
          config.env || config.secrets
            ? { ...(config.env ?? {}), ...(config.secrets ?? {}) }
            : undefined,
        )
        inspections.set(id, rec)
        return rec
      },
      endpoint: async (port) => ({
        port,
        host: `${id}-${port}.cf.test`,
        url: `https://${id}-${port}.cf.test`,
        protocol: 'https',
      }),
      waitForPorts: async () => undefined,
      signal: async () => {
        liveEnvs.delete(id)
        const current = inspections.get(id)
        if (current) inspections.set(id, { ...current, state: 'stopped' })
      },
      sleep: async () => {
        liveEnvs.delete(id)
        const current = inspections.get(id)
        if (current) inspections.set(id, { ...current, state: 'sleeping' })
      },
      wake: async () => {
        const current = inspections.get(id)
        if (!current) throw new Error('missing')
        const priorEnv = bootConfigs.get(id)?.env
        const sealed = sealedMetaSecrets.get(id)
        const unsealed = sealed
          ? await unsealSecrets(TOKEN_SECRET, id, sealed)
          : undefined
        liveEnvs.set(
          id,
          priorEnv || unsealed
            ? { ...(priorEnv ?? {}), ...(unsealed ?? {}) }
            : undefined,
        )
        const next: ContainerInspection = { ...current, state: 'running' }
        inspections.set(id, next)
        return next
      },
      destroy: async () => {
        inspections.delete(id)
        filesBySandbox.delete(id)
        liveEnvs.delete(id)
        sealedMetaSecrets.delete(id)
      },
      exec: async (req) => {
        const argv = Array.isArray(req.command)
          ? req.command
          : ['sh', '-c', req.command]
        if (argv[0] === 'echo') {
          return {
            code: 0,
            stdout: `${argv.slice(1).join(' ')}\n`,
            stderr: '',
            timedOut: false,
            killed: false,
            durationMs: 1,
          }
        }
        return {
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          killed: false,
          durationMs: 1,
        }
      },
      logs: async () => `ready ${id}\n`,
      setInactivityTimeout: async () => undefined,
      snapshot: async () => {
        const snapId = `snap-${snapshotData.size + 1}`
        const cloned = new Map<string, Uint8Array>()
        let total = 0
        for (const [k, v] of filesOf(id)) {
          cloned.set(k, new Uint8Array(v))
          total += v.byteLength
        }
        snapshotData.set(snapId, cloned)
        return {
          id: snapId,
          sizeBytes: total,
          at: new Date().toISOString(),
          dir: '/data',
        }
      },
      restore: async (_sandboxId, snapshotId) => {
        const saved = snapshotData.get(snapshotId)
        if (!saved) return
        const target = filesOf(id)
        for (const [k, v] of saved) target.set(k, new Uint8Array(v))
      },
    }),
    deleteSnapshot: async (snapshotId) => snapshotData.delete(snapshotId),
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
    syncExpirationAlarm: async () => {
      alarmSyncs += 1
    },
    getSnapshot: async (id) => snapshots.get(id) ?? null,
    listSnapshots: async (sandboxId) =>
      [...snapshots.values()].filter((s) => s.sandbox === sandboxId),
    putSnapshot: async (rec) => {
      snapshots.set(rec.id, rec)
    },
    deleteSnapshot: async (sandboxId, snapshotId) => {
      const snap = snapshots.get(snapshotId)
      if (!snap || snap.sandbox !== sandboxId) return false
      return snapshots.delete(snapshotId)
    },
    getIdempotent: async (project, key) =>
      idempotent.get(`${project}:${key}`) ?? null,
    putIdempotent: async (project, key, entry) => {
      idempotent.set(`${project}:${key}`, entry)
    },
  }

  const backend = new CloudflareContainerBackend(host)

  const router = (async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init)
    const url = new URL(req.url)
    const agentMatch = /^\/_sandboxes\/([^/]+)(\/_hermitbox(?:\/.*)?)$/.exec(
      url.pathname,
    )
    if (agentMatch) {
      const sandboxId = decodeURIComponent(agentMatch[1] ?? '')
      const auth = req.headers.get('authorization') ?? ''
      const tok = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
      const claims = await verifySandboxToken(TOKEN_SECRET, tok, sandboxId)
      const active = inspections.get(sandboxId)
      if (!claims || !active || claims.epoch !== active.generation) {
        return Response.json(
          { error: { code: 'unauthorized', message: 'Invalid sandbox token' } },
          { status: StatusCodes.UNAUTHORIZED },
        )
      }
      const agentUrl = new URL(req.url)
      agentUrl.pathname = agentMatch[2] ?? '/_hermitbox'
      const files = filesOf(sandboxId)
      const runtime = host.instance(sandboxId)
      return handleAgentRequest(
        new Request(agentUrl.toString(), req),
        {
          exec: (execReq) => runtime.exec(execReq),
          spawn: async (execReq) => {
            spawns += 1
            const cmdList = Array.isArray(execReq.command)
              ? execReq.command
              : [execReq.command]
            if (cmdList[0] === 'cat' && execReq.stdinPipe) {
              const chunks: Uint8Array[] = []
              let resolveCat: (res: {
                code: number
                stdout: string
                stderr: string
                timedOut: boolean
                killed: boolean
                durationMs: number
              }) => void = () => undefined
              const promise = new Promise<{
                code: number
                stdout: string
                stderr: string
                timedOut: boolean
                killed: boolean
                durationMs: number
              }>((resolve) => {
                resolveCat = resolve
              })
              return {
                pid: 4240,
                promise,
                writeStdin: async (bytes) => {
                  const copy = new Uint8Array(bytes)
                  chunks.push(copy)
                  execReq.onOutput?.({ stream: 'stdout', bytes: copy })
                },
                closeStdin: async () => {
                  const merged = new Uint8Array(
                    chunks.reduce((sum, c) => sum + c.byteLength, 0),
                  )
                  let at = 0
                  for (const c of chunks) {
                    merged.set(c, at)
                    at += c.byteLength
                  }
                  resolveCat({
                    code: 0,
                    stdout: new TextDecoder().decode(merged),
                    stderr: '',
                    timedOut: false,
                    killed: false,
                    durationMs: 1,
                  })
                },
                signal: async (sig: string) => {
                  signalsReceived.push({ sandboxId, signal: sig })
                  resolveCat({
                    code: 1,
                    stdout: '',
                    stderr: '',
                    timedOut: false,
                    killed: true,
                    durationMs: 1,
                  })
                },
              }
            }
            if (cmdList[0] === 'stream-ready') {
              let resolveDone: (res: {
                code: number
                stdout: string
                stderr: string
                timedOut: boolean
                killed: boolean
                durationMs: number
              }) => void = () => undefined
              const promise = new Promise<{
                code: number
                stdout: string
                stderr: string
                timedOut: boolean
                killed: boolean
                durationMs: number
              }>((resolve) => {
                resolveDone = resolve
              })
              queueMicrotask(() => {
                execReq.onOutput?.({
                  stream: 'stdout',
                  bytes: new TextEncoder().encode('ready\n'),
                })
              })
              return {
                pid: 4241,
                promise,
                signal: async (sig: string) => {
                  signalsReceived.push({ sandboxId, signal: sig })
                  resolveDone({
                    code: 1,
                    stdout: 'ready\n',
                    stderr: '',
                    timedOut: false,
                    killed: true,
                    durationMs: 1,
                  })
                },
              }
            }
            if (cmdList[0] === 'sleep') {
              let resolveDone: (res: {
                code: number
                stdout: string
                stderr: string
                timedOut: boolean
                killed: boolean
                durationMs: number
              }) => void = () => undefined
              const promise = new Promise<{
                code: number
                stdout: string
                stderr: string
                timedOut: boolean
                killed: boolean
                durationMs: number
              }>((resolve) => {
                resolveDone = resolve
              })
              return {
                pid: 4242,
                promise,
                signal: async (sig: string) => {
                  signalsReceived.push({ sandboxId, signal: sig })
                  resolveDone({
                    code: 1,
                    stdout: '',
                    stderr: '',
                    timedOut: false,
                    killed: true,
                    durationMs: 1,
                  })
                },
              }
            }
            const res = await runtime.exec(execReq)
            return {
              pid: 4243,
              promise: Promise.resolve(res),
              signal: async (sig: string) => {
                signalsReceived.push({ sandboxId, signal: sig })
              },
            }
          },
          files: {
            readFile: async (path) => {
              const data = files.get(path)
              if (!data)
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
              return data
            },
            writeFile: async (path, bytes) => {
              files.set(path, bytes)
            },
            removeFile: async (path) => {
              files.delete(path)
            },
            stat: async (path) => {
              const data = files.get(path)
              if (!data)
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
              return {
                name: path.split('/').pop() ?? path,
                kind: 'file',
                size: data.byteLength,
                modified: 0,
              }
            },
            list: async () =>
              [...files.entries()].map(([p, d]) => ({
                name: p.split('/').pop() ?? p,
                kind: 'file' as const,
                size: d.byteLength,
                modified: 0,
              })),
            mkdir: async () => undefined,
            move: async (from, to) => {
              const data = files.get(from)
              if (!data)
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
              files.set(to, data)
              files.delete(from)
            },
          },
        },
        registryOf(sandboxId),
      )
    }

    return handleControlRequest(req, {
      apiKey: API_KEY,
      tokenSecret: TOKEN_SECRET,
      backend,
      store,
      edgeDomain: 'cf.example',
    })
  }) as typeof fetch

  return {
    fetch: router,
    sandboxes,
    snapshots,
    liveEnvs,
    bootConfigs,
    inspections,
    signalsReceived,
    alarmSyncCount: () => alarmSyncs,
    spawnCount: () => spawns,
    backend,
    store,
  }
}

describe('Hermitbox SDK round-trip over @hermitbox/cloudflare', () => {
  test('exercises create, run, files, endpoints, sleep, wake, stop, snapshot, fork, and delete', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const proj = await hb.project()
    expect(proj.defaults?.isolation).toBe('container')

    const box = await hb.sandbox({
      image: 'node',
      isolation: 'container',
      ports: [{ name: 'web', port: 8787, audience: 'public' }],
      egress: { allow: ['registry.npmjs.org'] },
    })

    expect(box.isolation).toBe('container')
    expect(box.backend).toEqual({ engine: 'cloudflare', rootless: true })
    expect(box.guarantees?.['host-firewall']).toBe(true)
    expect(box.guarantees?.['own-kernel']).toBe(false)

    const runResult = await box.run(['echo', 'hello-cf'])
    expect(runResult.code).toBe(0)
    expect(runResult.stdout).toBe('hello-cf\n')

    await box.write('greeting.txt', 'cloudflare-containers')
    expect(await box.read('greeting.txt')).toBe('cloudflare-containers')
    expect((await box.files.stat('greeting.txt')).size).toBe(21)

    const endpoints = await box.endpoints()
    expect(endpoints).toHaveLength(1)
    expect(endpoints[0]?.hostname).toBe(`${box.id}-8787.cf.example`)

    await expect(box.read('../etc/passwd')).rejects.toThrow(/escapes/)

    const snap = await box.snapshot()
    const fork = await snap.fork({
      ports: [{ name: 'web', port: 8787, audience: 'public' }],
    })
    expect(await fork.read('greeting.txt')).toBe('cloudflare-containers')
    expect(fork.backend?.engine).toBe('cloudflare')

    await box.sleep()
    expect(box.state).toBe('sleeping')
    const peek = await hb.sandbox(box.id, { wake: false })
    expect(peek.state).toBe('sleeping')
    const woken = await hb.sandbox(box.id)
    expect(woken.state).toBe('running')

    await box.stop()
    expect(box.state).toBe('stopped')
    await box.start()
    expect(box.state).toBe('running')

    await box.delete()
    let missingErr: unknown
    try {
      await hb.sandbox(box.id, { wake: false })
    } catch (err) {
      missingErr = err
    }
    expect(missingErr).toBeInstanceOf(HermitboxError)
    expect((missingErr as HermitboxError).status).toBe(StatusCodes.NOT_FOUND)
  })

  test('refuses unsupported isolation, guarantees, CIDR rules, oversized units, and reports plain internet honestly', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    for (const bad of [
      { image: 'node', isolation: 'vm' as const },
      { image: 'node', require: ['own-kernel' as const] },
      { image: 'node', require: ['memory-sleep' as const] },
      { image: 'node', egress: { allow: ['10.0.0.0/8'] } },
      { image: 'undeclared/custom:latest' },
      { image: 'node', units: 100 },
    ]) {
      let caught: unknown
      try {
        await hb.sandbox(bad)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HermitboxError)
      expect((caught as HermitboxError).status).toBe(
        StatusCodes.UNPROCESSABLE_ENTITY,
      )
    }

    const open = await hb.sandbox({ image: 'node' })
    expect(open.guarantees?.['host-firewall']).toBe(false)
    await open.delete()
  })

  test('seals secrets at rest without plaintext persistence and recovers them across wake, stop/start, and network changes', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const box = await hb.sandbox({
      image: 'node',
      env: { PUBLIC_VAR: 'visible' },
      secrets: { API_SECRET: 'top-secret' },
    })

    expect(sim.liveEnvs.get(box.id)?.PUBLIC_VAR).toBe('visible')
    expect(sim.liveEnvs.get(box.id)?.API_SECRET).toBe('top-secret')
    expect(sim.bootConfigs.get(box.id)?.env).toEqual({ PUBLIC_VAR: 'visible' })
    expect(sim.bootConfigs.get(box.id)?.env?.API_SECRET).toBeUndefined()
    expect(sim.bootConfigs.get(box.id)?.secrets).toEqual({
      API_SECRET: 'top-secret',
    })

    const storedSandbox = sim.sandboxes.get(box.id)
    expect(storedSandbox?.spec.env).toEqual({ PUBLIC_VAR: 'visible' })
    expect(storedSandbox?.spec.env?.API_SECRET).toBeUndefined()
    expect(storedSandbox?.sealedSecrets).toMatch(/^v1\./)
    expect(JSON.stringify(storedSandbox)).not.toContain('top-secret')
    expect(JSON.stringify(box.toJSON())).not.toContain('sealedSecrets')

    if (storedSandbox?.sealedSecrets) {
      await expect(
        unsealSecrets(
          TOKEN_SECRET,
          'other-sandbox-id',
          storedSandbox.sealedSecrets,
        ),
      ).rejects.toThrow()
      const segs = storedSandbox.sealedSecrets.split('.')
      const cipherSeg = segs[2] ?? ''
      const flipped = cipherSeg.startsWith('A') ? 'B' : 'A'
      const tampered = `${segs[0]}.${segs[1]}.${flipped}${cipherSeg.slice(1)}`
      await expect(
        unsealSecrets(TOKEN_SECRET, box.id, tampered),
      ).rejects.toThrow()
    }

    const snap = await box.snapshot()
    const storedSnapshot = sim.snapshots.get(snap.id)
    expect(storedSnapshot?.spec.env).toEqual({ PUBLIC_VAR: 'visible' })
    expect(storedSnapshot?.spec.env?.API_SECRET).toBeUndefined()
    expect(JSON.stringify(storedSnapshot)).not.toContain('sealedSecrets')
    expect(JSON.stringify(storedSnapshot)).not.toContain('top-secret')

    await box.sleep()
    expect(sim.liveEnvs.get(box.id)).toBeUndefined()
    await box.wake()
    expect(sim.liveEnvs.get(box.id)?.PUBLIC_VAR).toBe('visible')
    expect(sim.liveEnvs.get(box.id)?.API_SECRET).toBe('top-secret')

    await box.stop()
    expect(sim.liveEnvs.get(box.id)).toBeUndefined()
    await box.start()
    expect(sim.liveEnvs.get(box.id)?.PUBLIC_VAR).toBe('visible')
    expect(sim.liveEnvs.get(box.id)?.API_SECRET).toBe('top-secret')

    await box.network('none')
    expect(sim.liveEnvs.get(box.id)?.PUBLIC_VAR).toBe('visible')
    expect(sim.liveEnvs.get(box.id)?.API_SECRET).toBe('top-secret')

    const deferred = await hb.sandbox({
      image: 'node',
      secrets: { X: 'cold-secret' },
      start: false,
    })
    expect(deferred.state).toBe('stopped')
    const storedDeferred = sim.sandboxes.get(deferred.id)
    expect(storedDeferred?.sealedSecrets).toMatch(/^v1\./)
    expect(JSON.stringify(storedDeferred)).not.toContain('cold-secret')
    await deferred.start()
    expect(sim.liveEnvs.get(deferred.id)?.X).toBe('cold-secret')

    await box.delete()
    await deferred.delete()
  })

  test('replays identical Idempotency-Key creates and rejects mismatched reuse', async () => {
    const sim = createSimulatedCloudflare()
    const headers = {
      authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/json',
      'idempotency-key': 'create-box-1',
    }

    const first = await sim.fetch('https://cf.example/v1/sandboxes', {
      method: 'POST',
      headers,
      body: JSON.stringify({ image: 'node', env: { FOO: '1' } }),
    })
    expect(first.status).toBe(StatusCodes.CREATED)
    const firstBody = (await first.json()) as { id: string }

    const replay = await sim.fetch('https://cf.example/v1/sandboxes', {
      method: 'POST',
      headers,
      body: JSON.stringify({ image: 'node', env: { FOO: '1' } }),
    })
    expect(replay.status).toBe(StatusCodes.CREATED)
    const replayBody = (await replay.json()) as { id: string }
    expect(replayBody.id).toBe(firstBody.id)

    const mismatch = await sim.fetch('https://cf.example/v1/sandboxes', {
      method: 'POST',
      headers,
      body: JSON.stringify({ image: 'node', env: { FOO: '2' } }),
    })
    expect(mismatch.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const mismatchBody = (await mismatch.json()) as {
      error: { code: string }
    }
    expect(mismatchBody.error.code).toBe('idempotency_key_reused')
  })

  test('rejects stale-epoch agent tokens after stop and start', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })
    const box = await hb.sandbox({ image: 'node' })

    const tokRes = await sim.fetch(
      `https://cf.example/v1/sandboxes/${encodeURIComponent(box.id)}/token`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${API_KEY}` },
      },
    )
    expect(tokRes.status).toBe(StatusCodes.OK)
    const tokPayload = (await tokRes.json()) as {
      token: string
      epoch: number
      url: string
    }
    expect(tokPayload.epoch).toBe(1)

    const okHealth = await sim.fetch(`${tokPayload.url}/_hermitbox/health`, {
      headers: { authorization: `Bearer ${tokPayload.token}` },
    })
    expect(okHealth.status).toBe(StatusCodes.OK)

    await box.stop()
    await box.start()

    const staleHealth = await sim.fetch(`${tokPayload.url}/_hermitbox/health`, {
      headers: { authorization: `Bearer ${tokPayload.token}` },
    })
    expect(staleHealth.status).toBe(StatusCodes.UNAUTHORIZED)
    await box.delete()
  })

  test('applies fork snapshot only on first boot across stop/start, network changes, and deferred starts', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const src = await hb.sandbox({ image: 'node' })
    await src.write('greeting.txt', 'v1-initial')
    const snap = await src.snapshot()

    const fork = await snap.fork()
    expect(await fork.read('greeting.txt')).toBe('v1-initial')
    await fork.write('greeting.txt', 'v2-mutated')

    await fork.stop()
    await fork.start()
    expect(await fork.read('greeting.txt')).toBe('v2-mutated')

    await fork.network('none')
    expect(await fork.read('greeting.txt')).toBe('v2-mutated')

    const deferred = await hb.sandbox({ snapshot: snap.id, start: false })
    expect(deferred.state).toBe('stopped')
    await deferred.start()
    expect(await deferred.read('greeting.txt')).toBe('v1-initial')
    await deferred.write('greeting.txt', 'v3-after-first-start')
    await deferred.stop()
    await deferred.start()
    expect(await deferred.read('greeting.txt')).toBe('v3-after-first-start')
  })

  test('preserves inherited image or applies explicit override when forking a snapshot', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const pyBox = await hb.sandbox({ image: 'python' })
    expect(sim.bootConfigs.get(pyBox.id)?.image).toBe(
      'registry.cloudflare.com/test/python:3.12',
    )
    const pySnap = await pyBox.snapshot()

    const inherited = await pySnap.fork()
    expect(sim.bootConfigs.get(inherited.id)?.image).toBe(
      'registry.cloudflare.com/test/python:3.12',
    )

    const overridden = await hb.sandbox({ snapshot: pySnap.id, image: 'node' })
    expect(sim.bootConfigs.get(overridden.id)?.image).toBe(
      'registry.cloudflare.com/test/node:24',
    )
  })

  test('delivers process signals and kill-all to spawned live processes', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const box = await hb.sandbox({ image: 'node' })
    const tokRes = await sim.fetch(
      `https://cf.example/v1/sandboxes/${encodeURIComponent(box.id)}/token`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${API_KEY}` },
      },
    )
    const tok = (await tokRes.json()) as { token: string; url: string }
    const agentHeaders = {
      authorization: `Bearer ${tok.token}`,
      'content-type': 'application/json',
    }

    const startRes = await sim.fetch(`${tok.url}/_hermitbox/processes`, {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({ command: ['sleep', '30'] }),
    })
    expect(startRes.status).toBe(StatusCodes.OK)
    const proc1 = (await startRes.json()) as {
      id: string
      pid: number
      running: boolean
    }
    expect(proc1.running).toBe(true)
    expect(proc1.pid).toBe(4242)

    const sigRes = await sim.fetch(
      `${tok.url}/_hermitbox/processes/${encodeURIComponent(proc1.id)}/signal`,
      {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ signal: 'SIGTERM' }),
      },
    )
    expect(sigRes.status).toBe(StatusCodes.NO_CONTENT)
    const waitRes = await sim.fetch(
      `${tok.url}/_hermitbox/processes/${encodeURIComponent(proc1.id)}/wait`,
      { headers: agentHeaders },
    )
    const waited = (await waitRes.json()) as { killed: boolean }
    expect(waited.killed).toBe(true)
    expect(sim.signalsReceived).toContainEqual({
      sandboxId: box.id,
      signal: 'SIGTERM',
    })

    const startRes2 = await sim.fetch(`${tok.url}/_hermitbox/processes`, {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({ command: ['sleep', '30'] }),
    })
    const proc2 = (await startRes2.json()) as { id: string }

    const killAllRes = await sim.fetch(
      `${tok.url}/_hermitbox/processes/kill-all`,
      { method: 'POST', headers: agentHeaders },
    )
    expect(killAllRes.status).toBe(StatusCodes.OK)
    const killAllBody = (await killAllRes.json()) as { killed: string[] }
    expect(killAllBody.killed).toEqual([proc2.id])
    expect(sim.signalsReceived).toContainEqual({
      sandboxId: box.id,
      signal: 'SIGKILL',
    })
  })

  test('schedules expiration alarms, reaps expired sandboxes, and enforces expiry lazily on access', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const beforeSyncs = sim.alarmSyncCount()
    const ttlBox = await hb.sandbox({ image: 'node', name: 'ttl-box', ttl: 60 })
    expect(sim.alarmSyncCount()).toBeGreaterThan(beforeSyncs)
    expect(ttlBox.toJSON().expiresAt).not.toBeNull()

    const afterCreateSyncs = sim.alarmSyncCount()
    const lifeRes = await sim.fetch(
      `https://cf.example/v1/sandboxes/${encodeURIComponent(ttlBox.id)}/lifetime`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ttl: 120 }),
      },
    )
    expect(lifeRes.status).toBe(StatusCodes.OK)
    expect(sim.alarmSyncCount()).toBeGreaterThan(afterCreateSyncs)

    const nextExpiry = await reapExpiredSandboxes(
      sim.store,
      sim.backend,
      Date.now() + 1000 * 1000,
    )
    expect(nextExpiry).toBeNull()
    expect(sim.sandboxes.get(ttlBox.id)).toBeUndefined()
    expect(sim.inspections.get(ttlBox.id)).toBeUndefined()

    const lazyBox = await hb.sandbox({
      image: 'node',
      name: 'lazy-expire',
      ttl: 60,
    })
    const storedLazy = sim.sandboxes.get(lazyBox.id)
    expect(storedLazy).toBeDefined()
    if (storedLazy) {
      sim.sandboxes.set(lazyBox.id, {
        ...storedLazy,
        expiresAt: new Date(Date.now() - 5000).toISOString(),
      })
    }

    let expiredErr: unknown
    try {
      await hb.sandbox(lazyBox.id, { wake: false })
    } catch (err) {
      expiredErr = err
    }
    expect(expiredErr).toBeInstanceOf(HermitboxError)
    expect((expiredErr as HermitboxError).status).toBe(StatusCodes.NOT_FOUND)
    expect(sim.sandboxes.get(lazyBox.id)).toBeUndefined()
    expect(sim.inspections.get(lazyBox.id)).toBeUndefined()

    const recreated = await hb.sandbox({ image: 'node', name: 'lazy-expire' })
    expect(recreated.toJSON().name).toBe('lazy-expire')
    await recreated.delete()
  })

  test('deduplicates process starts by Idempotency-Key and rejects mismatched reuse', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const box = await hb.sandbox({ image: 'node' })
    const tokRes = await sim.fetch(
      `https://cf.example/v1/sandboxes/${encodeURIComponent(box.id)}/token`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${API_KEY}` },
      },
    )
    const tok = (await tokRes.json()) as { token: string; url: string }
    const baseHeaders = {
      authorization: `Bearer ${tok.token}`,
      'content-type': 'application/json',
      'idempotency-key': 'proc-idem-1',
    }

    const beforeSpawns = sim.spawnCount()
    const first = await sim.fetch(`${tok.url}/_hermitbox/processes`, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ command: ['echo', 'one'], env: { A: '1' } }),
    })
    expect(first.status).toBe(StatusCodes.OK)
    const firstView = (await first.json()) as { id: string }
    expect(sim.spawnCount()).toBe(beforeSpawns + 1)

    const replay = await sim.fetch(`${tok.url}/_hermitbox/processes`, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ command: ['echo', 'one'], env: { A: '1' } }),
    })
    expect(replay.status).toBe(StatusCodes.OK)
    const replayView = (await replay.json()) as { id: string }
    expect(replayView.id).toBe(firstView.id)
    expect(sim.spawnCount()).toBe(beforeSpawns + 1)

    const mismatch = await sim.fetch(`${tok.url}/_hermitbox/processes`, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ command: ['echo', 'two'], env: { A: '1' } }),
    })
    expect(mismatch.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const errBody = (await mismatch.json()) as { error: { code: string } }
    expect(errBody.error.code).toBe('idempotency_key_reused')
    expect(sim.spawnCount()).toBe(beforeSpawns + 1)
    await box.delete()
  })

  test('pipes process stdin end-to-end through the SDK and refuses stdin when runtime lacks piping', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const box = await hb.sandbox({ image: 'node' })
    const out = await box.run(['cat'], { stdin: 'piped-via-sdk' })
    expect(out.code).toBe(0)
    expect(out.stdout).toBe('piped-via-sdk')
    await box.delete()

    let execCalled = false
    const nonStdinRes = await handleAgentRequest(
      new Request('https://cf.example/_hermitbox/processes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: ['cat'], stdin: true }),
      }),
      {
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
        files: {
          readFile: async () => new Uint8Array(),
          writeFile: async () => undefined,
          removeFile: async () => undefined,
          stat: async () => ({
            name: 'data',
            kind: 'directory',
            size: 0,
            modified: 0,
          }),
          list: async () => [],
          mkdir: async () => undefined,
          move: async () => undefined,
        },
      },
      new ProcessRegistry(),
    )
    expect(execCalled).toBe(false)
    expect(nonStdinRes.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const errPayload = (await nonStdinRes.json()) as {
      error: { code: string }
    }
    expect(errPayload.error.code).toBe('unsupported_capability')
  })

  test('streams live NDJSON output chunks before a running process exits', async () => {
    const sim = createSimulatedCloudflare()
    const hb = new Hermitbox({
      url: 'https://cf.example',
      key: API_KEY,
      fetch: sim.fetch,
    })

    const box = await hb.sandbox({ image: 'node' })
    const proc = await box.spawn(['stream-ready'])
    const received: string[] = []
    for await (const chunk of proc.stream()) {
      if (chunk.stream === 'stdout') {
        received.push(chunk.data)
        if (received.join('').includes('ready\n')) {
          await proc.kill()
        }
      }
    }
    expect(received.join('')).toBe('ready\n')
    expect(sim.signalsReceived).toContainEqual({
      sandboxId: box.id,
      signal: 'KILL',
    })
    await box.delete()
  })
})
