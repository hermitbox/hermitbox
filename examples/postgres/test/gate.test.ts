/** Tests of the gate's caps on databases alive at once, overall and from one address, and made in an hour. */
import { expect, mock, test } from 'bun:test'
import { DAY_MS, HOUR_MS } from '../../../control/src/durations.ts'
import { limits } from '../src/limits.ts'
import { memorySql } from './sql.ts'

class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
// Every export the other workspaces' tests import, since one bun test
// process shares this mock with them.
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { Gate } = await import('../src/gate.ts')

function gate(vars: Record<string, string> = {}) {
  const ctx = { storage: { sql: memorySql() } }
  return new Gate(ctx as never, vars)
}

test('the demo refuses past its databases alive at once, and says why', async () => {
  const g = gate({ POSTGRES_LIVE: '2', POSTGRES_ADDRESS: '5' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect((await g.admit('b', '2.2.2.2', 0)).ok).toBe(true)
  expect(await g.admit('c', '3.3.3.3', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('Every database the demo keeps is taken'),
  })
  g.gone('a')
  expect((await g.admit('c', '3.3.3.3', 0)).ok).toBe(true)
})

test('one address holds at most its databases, forks included', async () => {
  const g = gate({ POSTGRES_ADDRESS: '2' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect((await g.admit('fork-of-a', '1.1.1.1', 0)).ok).toBe(true)
  expect(await g.admit('b', '1.1.1.1', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('This address holds as many databases'),
  })
  g.release('fork-of-a')
  expect((await g.admit('b', '1.1.1.1', 0)).ok).toBe(true)
})

test('one address makes at most its databases an hour, deleted or not', async () => {
  const g = gate({ POSTGRES_ADDRESS: '100' })
  for (let i = 0; i < limits.perAddress; i++) {
    expect((await g.admit(`d${i}`, '1.1.1.1', i)).ok).toBe(true)
    g.gone(`d${i}`)
  }
  expect(await g.admit('next', '1.1.1.1', 10)).toEqual({
    ok: false,
    reason: expect.stringContaining('several databases in the last hour'),
  })
  expect((await g.admit('later', '1.1.1.1', HOUR_MS + 10)).ok).toBe(true)
})

test('a database is known until it is gone or reaches its maximum age', async () => {
  const g = gate({ POSTGRES_MAX_AGE_DAYS: '3' })
  const a = await g.admit('a', '1.1.1.1', 0)
  await g.admit('b', '2.2.2.2', 0)
  expect(a).toEqual({ ok: true, maxAt: 3 * DAY_MS })
  expect(g.known('a', DAY_MS)).toBe(true)
  g.gone('a')
  expect(g.known('a', DAY_MS)).toBe(false)
  expect(g.known('b', 3 * DAY_MS - 1)).toBe(true)
  expect(g.known('b', 3 * DAY_MS)).toBe(false)
  expect(g.known('never-made', 0)).toBe(false)
})
