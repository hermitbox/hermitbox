// SPDX-License-Identifier: Apache-2.0
/** A visitor's session against a stand-in for Hermitbox's public API: which calls each verb
 * makes, what it keeps and deletes, and how the cap on awake machines refuses. */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { Capacity } from '../src/capacity.ts'
import type { Env, Namespace, ObjectState, Storage } from '../src/runtime.ts'
import { LinuxSession } from '../src/session.ts'

function storage(): Storage {
  const kept = new Map<string, unknown>()
  return {
    get: async <T>(key: string) => structuredClone(kept.get(key)) as T,
    put: async (key, value) => {
      kept.set(key, structuredClone(value))
    },
    delete: async (key) => kept.delete(key),
    setAlarm: async () => undefined,
    deleteAlarm: async () => undefined,
  }
}

function state(): ObjectState {
  return { storage: storage(), blockConcurrencyWhile: (work) => work() }
}

/** The public API's answers, in the shapes the demo reads, and every call it was asked. */
class Host {
  calls: string[] = []
  #made = 0
  fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    const method = init?.method ?? 'GET'
    this.calls.push(`${method} ${path}`)
    const sandbox = () => {
      this.#made += 1
      return Response.json({ id: `sbx${this.#made}`, state: 'running' })
    }
    if (method === 'POST' && path === '/v1/sandboxes') return sandbox()
    if (method === 'POST' && /^\/v1\/snapshots\/[^/]+\/sandboxes$/.test(path))
      return sandbox()
    const snapshot = path.match(/^\/v1\/sandboxes\/([^/]+)\/snapshots$/)
    if (snapshot)
      return Response.json({ id: `snp-${snapshot[1]}-${this.calls.length}` })
    if (path.endsWith('/sleep'))
      return Response.json({
        sandbox: { state: 'stopped' },
        tier: 'stopped',
      })
    if (path.endsWith('/stop')) return Response.json({ state: 'stopped' })
    if (method === 'DELETE') return Response.json({ existed: true })
    return Response.json(
      { error: { code: 'not_found', message: 'No such call' } },
      { status: StatusCodes.NOT_FOUND },
    )
  }
}

function namespace(make: () => { fetch(request: Request): Promise<Response> }) {
  const objects = new Map<string, ReturnType<typeof make>>()
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get(id: { toString(): string }) {
      const name = id.toString()
      if (!objects.has(name)) objects.set(name, make())
      return objects.get(name)
    },
  } as unknown as Namespace
}

let host: Host
let original: typeof fetch

beforeEach(() => {
  host = new Host()
  original = globalThis.fetch
  globalThis.fetch = host.fetch as typeof fetch
})

afterEach(() => {
  globalThis.fetch = original
})

function env(vars: Record<string, string> = {}): Env {
  const made: Env = {
    HERMITBOX_API_URL: 'https://hermitbox.example',
    HERMITBOX_API_KEY: 'key',
    TURNSTILE_SITE_KEY: '',
    TURNSTILE_SECRET: '',
    ...vars,
  } as unknown as Env
  made.CAPACITY = namespace(() => new Capacity(state(), made))
  return made
}

async function visitor(shared = env()) {
  const session = new LinuxSession(state(), shared)
  await Promise.resolve()
  return session
}

describe('a visitor', () => {
  test('starts one machine, and a second start shares it', async () => {
    const session = await visitor()
    const first = await session.start('s', '203.0.113.7')
    const again = await session.start('s', '203.0.113.7')
    expect(first.machines).toEqual([
      { slot: 1, id: 'sbx1', state: 'running', from: null },
    ])
    expect(again.machines).toEqual(first.machines)
    expect(host.calls).toEqual(['POST /v1/sandboxes'])
  })

  test('rewinds into a new sandbox and keeps the old one, stopped, for its snapshot', async () => {
    const session = await visitor()
    await session.start('s', '')
    const taken = await session.snapshot(1)
    expect(taken.name).toBe('snapshot 1')
    expect(taken.restarted).toBe(true)
    const snapshot = taken.snapshots[0].id
    const back = await session.rewind('s', snapshot)
    expect(back.machines).toEqual([
      { slot: 1, id: 'sbx2', state: 'running', from: 'snapshot 1' },
    ])
    // The old machine stops before the new one is made, so its room on the host is free.
    await session.sleep(1)
    expect(host.calls).toEqual([
      'POST /v1/sandboxes',
      'POST /v1/sandboxes/sbx1/snapshots',
      'POST /v1/sandboxes/sbx1/stop',
      `POST /v1/snapshots/${snapshot}/sandboxes`,
      'POST /v1/sandboxes/sbx2/sleep',
    ])
  })

  test('a rewind the host has no room for leaves the old machine asleep, not gone', async () => {
    const session = await visitor(env({ LINUX_RUNNING: '1' }))
    await session.start('s', '')
    const { snapshots } = await session.snapshot(1)
    const full = host.fetch
    host.fetch = async (url, init) =>
      String(url).includes('/v1/snapshots/')
        ? Response.json(
            { error: { code: 'no_room', message: 'The host is full' } },
            { status: StatusCodes.SERVICE_UNAVAILABLE },
          )
        : full(url, init)
    globalThis.fetch = host.fetch as typeof fetch
    await expect(session.rewind('s', snapshots[0].id)).rejects.toMatchObject({
      code: 'no_room',
    })
    const after = await session.visit()
    expect(after.machines).toEqual([
      { slot: 1, id: 'sbx1', state: 'stopped', from: null },
    ])
    expect(after.snapshots).toHaveLength(1)
  })

  test('forks a second machine beside the first, once', async () => {
    const session = await visitor()
    await session.start('s', '')
    const { snapshots } = await session.snapshot(1)
    const forked = await session.fork('s', snapshots[0].id)
    expect(forked.machines.map((held) => [held.slot, held.from])).toEqual([
      [1, null],
      [2, 'snapshot 1'],
    ])
    await expect(session.fork('s', snapshots[0].id)).rejects.toMatchObject({
      code: 'two_open',
    })
    await session.close(2)
    await session.reset()
    expect(host.calls.slice(-2)).toEqual([
      'DELETE /v1/sandboxes/sbx2',
      'DELETE /v1/sandboxes/sbx1',
    ])
  })

  test('a fork past the cap is refused before anything is made', async () => {
    const shared = env({ LINUX_RUNNING: '1' })
    const session = await visitor(shared)
    await session.start('s', '')
    const { snapshots } = await session.snapshot(1)
    await expect(session.fork('s', snapshots[0].id)).rejects.toMatchObject({
      code: 'full',
      details: { capacity: 1 },
    })
    expect(host.calls).not.toContain(
      `POST /v1/snapshots/${snapshots[0].id}/sandboxes`,
    )
    // Asleep, the first machine gives its room back.
    const slept = await session.sleep(1)
    expect(slept.entries.at(-1)?.text).toBe('machine 1 asleep, files kept')
    expect((await session.fork('s', snapshots[0].id)).machines).toHaveLength(2)
  })

  test('a machine nobody watches sleeps, even after its session object was evicted', async () => {
    const shared = env()
    const kept = state()
    const first = new LinuxSession(kept, shared)
    await Promise.resolve()
    await first.start('s', '')
    // The runtime drops the object; the next alarm meets a new one built from storage alone.
    const again = new LinuxSession(kept, shared)
    await Promise.resolve()
    await again.alarm()
    const after = await again.visit()
    expect(after.machines[0].state).toBe('stopped')
    expect(after.entries.at(-1)?.text).toBe(
      'machine 1 asleep, files kept, after you left',
    )
  })

  test('a snapshot past the limit is deleted from Hermitbox', async () => {
    const session = await visitor(env({ LINUX_SNAPSHOTS: '1' }))
    await session.start('s', '')
    const first = (await session.snapshot(1)).snapshots[0].id
    const second = await session.snapshot(1)
    expect(second.snapshots.map((held) => held.name)).toEqual(['snapshot 2'])
    expect(host.calls).toContain(`DELETE /v1/sandboxes/sbx1/snapshots/${first}`)
  })
})

describe('the cap', () => {
  test('notes each wake and gives their median for the first screen', async () => {
    const capacity = new Capacity(state(), env())
    const ask = (path: string, body?: unknown) =>
      capacity
        .fetch(
          new Request(`https://capacity${path}`, {
            method: 'POST',
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        .then((response) => response.json())
    expect(await ask('/status')).toMatchObject({ awake: 0, wakeMs: null })
    for (const ms of [1800, 1600, 2400]) await ask('/woke', { ms })
    await ask('/woke', { ms: -1 })
    expect(await ask('/status')).toMatchObject({ wakeMs: 1800 })
  })
})
