/** Tests of the browser demo's gate: what it admits, and how it makes room in memory. */
import { expect, mock, test } from 'bun:test'
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS as MINUTE,
} from '../../../control/src/durations.ts'
import { memorySql } from './sql.ts'

class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
// Every class the repository takes from the module, since one test run shares the mock (L-196).
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { ADDRESS, BUSY, FULL, Gate } = await import('../src/gate.ts')

/** A gate over an in-memory database; `evicted` lists the browsers it told to stop. */
function gate(vars: Record<string, string> = {}) {
  const evicted: string[] = []
  const BROWSERS = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      evict: async () => {
        evicted.push(name)
      },
    }),
  }
  const g = new Gate(
    { storage: { sql: memorySql() } } as never,
    {
      ...vars,
      BROWSERS,
    } as never,
  )
  return { g, evicted }
}

test('it refuses past the browsers it keeps, and past an address share', async () => {
  const { g } = gate({
    BROWSER_KEPT_BROWSERS: '2',
    BROWSER_ADDRESS_BROWSERS: '1',
    BROWSER_LIVE_BROWSERS: '5',
  })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect(await g.admit('b', '1.1.1.1', 0)).toEqual({
    ok: false,
    reason: ADDRESS,
  })
  expect((await g.admit('b', '2.2.2.2', 0)).ok).toBe(true)
  expect(await g.admit('c', '3.3.3.3', 0)).toEqual({ ok: false, reason: FULL })
  g.gone('a')
  expect((await g.admit('c', '3.3.3.3', 0)).ok).toBe(true)
})

test('a browser past its maximum age stops counting', async () => {
  const { g } = gate({ BROWSER_KEPT_BROWSERS: '1', BROWSER_MAX_AGE_DAYS: '2' })
  const first = await g.admit('a', '1.1.1.1', 0)
  expect(first).toEqual({ ok: true, maxAt: 2 * DAY_MS })
  expect((await g.admit('b', '2.2.2.2', DAY_MS)).ok).toBe(false)
  expect((await g.admit('b', '2.2.2.2', 2 * DAY_MS)).ok).toBe(true)
})

test('one address makes only so many browsers an hour', async () => {
  const { g } = gate({
    BROWSER_KEPT_BROWSERS: '50',
    BROWSER_ADDRESS_BROWSERS: '50',
    BROWSER_LIVE_BROWSERS: '50',
  })
  for (let i = 0; i < 5; i++) {
    expect((await g.admit(`b${i}`, '1.1.1.1', i)).ok).toBe(true)
  }
  expect((await g.admit('b5', '1.1.1.1', 5)).ok).toBe(false)
  expect((await g.admit('b5', '1.1.1.1', HOUR_MS + 5)).ok).toBe(true)
})

test('memory runs out: the browser asleep longest is stopped, an awake one never', async () => {
  const { g, evicted } = gate({
    BROWSER_LIVE_BROWSERS: '2',
    BROWSER_KEPT_BROWSERS: '10',
    BROWSER_ADDRESS_BROWSERS: '10',
  })
  await g.admit('a', '1.1.1.1', 0)
  await g.admit('b', '2.2.2.2', 0)
  // Both awake: no room, and nothing is stopped for it.
  expect(await g.admit('c', '3.3.3.3', 1)).toEqual({ ok: false, reason: BUSY })
  expect(evicted).toEqual([])
  g.asleep('b', MINUTE)
  g.asleep('a', 2 * MINUTE)
  expect((await g.admit('c', '3.3.3.3', 3 * MINUTE)).ok).toBe(true)
  expect(evicted).toEqual(['b'])
  expect(g.counts(3 * MINUTE)).toEqual({ live: 2, kept: 3, liveMax: 2 })
  // b's visitor comes back: a, asleep the longest now, makes room.
  expect(await g.room('b', 4 * MINUTE)).toEqual({ ok: true })
  expect(evicted).toEqual(['b', 'a'])
  // a's visitor comes back while b and c are both awake.
  expect(await g.room('a', 5 * MINUTE)).toEqual({ ok: false, reason: BUSY })
})

test('a browser still in memory wakes without stopping another', async () => {
  const { g, evicted } = gate({ BROWSER_LIVE_BROWSERS: '1' })
  await g.admit('a', '1.1.1.1', 0)
  g.asleep('a', MINUTE)
  expect(await g.room('a', 2 * MINUTE)).toEqual({ ok: true })
  expect(evicted).toEqual([])
  g.stopped('a')
  expect(g.counts(3 * MINUTE).live).toBe(0)
  expect(await g.room('missing', 0)).toEqual({
    ok: false,
    reason: 'no such browser',
  })
})
