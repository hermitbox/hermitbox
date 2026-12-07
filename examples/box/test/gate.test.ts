/** Tests of the gate's caps on machines alive at once, overall and from one address. */
import { expect, mock, test } from 'bun:test'
import { DAY_MS } from '../../../control/src/durations.ts'
import { memorySql } from './sql.ts'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))
const { Gate } = await import('../src/gate.ts')

function gate(vars: Record<string, string> = {}) {
  const ctx = { storage: { sql: memorySql() } }
  return new Gate(ctx as never, vars)
}

test('the demo refuses past its machines alive at once, and says why', async () => {
  const g = gate({ BOX_LIVE_MACHINES: '2', BOX_ADDRESS_MACHINES: '5' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect((await g.admit('b', '2.2.2.2', 0)).ok).toBe(true)
  const refused = await g.admit('c', '3.3.3.3', 0)
  expect(refused).toEqual({
    ok: false,
    reason: expect.stringContaining('Every machine the demo keeps is taken'),
  })
  await g.gone('a')
  expect((await g.admit('c', '3.3.3.3', 0)).ok).toBe(true)
})

test('one address holds at most its machines alive at once', async () => {
  const g = gate({ BOX_ADDRESS_MACHINES: '1' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect(await g.admit('b', '1.1.1.1', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('This address holds as many machines'),
  })
  expect((await g.admit('c', '2.2.2.2', 0)).ok).toBe(true)
})

test('a machine past its maximum age no longer counts, told or not', async () => {
  const g = gate({ BOX_LIVE_MACHINES: '1', BOX_MAX_AGE_DAYS: '3' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect((await g.admit('b', '2.2.2.2', 3 * DAY_MS - 1)).ok).toBe(false)
  expect((await g.admit('b', '2.2.2.2', 3 * DAY_MS)).ok).toBe(true)
})

test('a machine keeps the maximum age it was made with', async () => {
  const ctx = { storage: { sql: memorySql() } }
  const before = new Gate(ctx as never, { BOX_MAX_AGE_DAYS: '2' })
  expect(await before.admit('a', '1.1.1.1', 0)).toEqual({
    ok: true,
    maxAt: 2 * DAY_MS,
  })
  // The setting lowered: the machine made before still counts until its own.
  const after = new Gate(ctx as never, {
    BOX_MAX_AGE_DAYS: '1',
    BOX_LIVE_MACHINES: '1',
  })
  expect((await after.admit('b', '2.2.2.2', DAY_MS + 1)).ok).toBe(false)
  expect((await after.admit('b', '2.2.2.2', 2 * DAY_MS)).ok).toBe(true)
})

test('a variable that is not a positive whole number keeps the default', async () => {
  const g = gate({ BOX_LIVE_MACHINES: 'many', BOX_ADDRESS_MACHINES: '0' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect((await g.admit('b', '1.1.1.1', 0)).ok).toBe(true)
  // The default is two machines from one address.
  expect((await g.admit('c', '1.1.1.1', 0)).ok).toBe(false)
})
