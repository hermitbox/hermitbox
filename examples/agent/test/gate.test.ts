/** Tests of the gate's caps on agents alive at once, overall and from one address. */
import { expect, mock, test } from 'bun:test'
import { DAY_MS } from '../../../control/src/durations.ts'
import { limits } from '../src/limits.ts'
import { memorySql } from './sql.ts'

// One `bun test` run shares this mock with every test file after it, so it
// carries each export they import (integrations/cloudflare's WorkerEntrypoint).
class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { Gate } = await import('../src/gate.ts')

function gate(vars: Record<string, string> = {}) {
  const ctx = { storage: { sql: memorySql() } }
  return new Gate(ctx as never, vars)
}

test('the demo refuses past its agents alive at once, and says why', async () => {
  const g = gate({ AGENT_LIVE_AGENTS: '2', AGENT_ADDRESS_AGENTS: '5' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect((await g.admit('b', '2.2.2.2', 0)).ok).toBe(true)
  expect(await g.admit('c', '3.3.3.3', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('Every agent the demo keeps is taken'),
  })
  g.gone('a')
  expect((await g.admit('c', '3.3.3.3', 0)).ok).toBe(true)
})

test('one address holds at most its agents alive at once', async () => {
  const g = gate({ AGENT_ADDRESS_AGENTS: '1' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect(await g.admit('b', '1.1.1.1', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('This address holds as many agents'),
  })
  g.release('a')
  expect((await g.admit('b', '1.1.1.1', 0)).ok).toBe(true)
})

test('an agent is known until it is gone or reaches its maximum age', async () => {
  const g = gate({ AGENT_MAX_AGE_DAYS: '3' })
  await g.admit('a', '1.1.1.1', 0)
  await g.admit('b', '2.2.2.2', 0)
  expect(g.known('a', 3 * DAY_MS - 1)).toBe(true)
  expect(g.known('a', 3 * DAY_MS)).toBe(false)
  g.gone('b')
  expect(g.known('b', 1)).toBe(false)
})

test('an agent keeps the maximum age it was made with', async () => {
  const ctx = { storage: { sql: memorySql() } }
  const before = new Gate(ctx as never, { AGENT_MAX_AGE_DAYS: '2' })
  expect(await before.admit('a', '1.1.1.1', 0)).toEqual({
    ok: true,
    maxAt: 2 * DAY_MS,
  })
  // The setting lowered: the agent made before still counts until its own.
  const after = new Gate(ctx as never, {
    AGENT_MAX_AGE_DAYS: '1',
    AGENT_LIVE_AGENTS: '1',
  })
  expect(after.known('a', DAY_MS + 1)).toBe(true)
  expect((await after.admit('b', '2.2.2.2', DAY_MS + 1)).ok).toBe(false)
  expect((await after.admit('b', '2.2.2.2', 2 * DAY_MS)).ok).toBe(true)
})

test('model calls are reserved within the day, and unused ones come back', async () => {
  const g = gate()
  const first = g.reserve(limits.stepsPerDay, 0)
  expect(first.ok).toBe(true)
  expect(g.reserve(1, 1)).toEqual({
    ok: false,
    reason: expect.stringContaining('all the model calls'),
  })
  if (!first.ok) return
  g.settle(first.id, 1, 0)
  expect(g.reserve(1, 2).ok).toBe(true)
  expect(g.reserve(1, limits.stepWindowMs + 1).ok).toBe(true)
})

test("a day's tokens close the gate until they leave the window", async () => {
  const g = gate()
  const one = g.reserve(1, 0)
  if (!one.ok) throw new Error('refused')
  g.settle(one.id, 0, limits.tokensPerDay)
  expect(g.reserve(1, 1).ok).toBe(false)
  expect(g.reserve(1, limits.stepWindowMs + 1).ok).toBe(true)
})
