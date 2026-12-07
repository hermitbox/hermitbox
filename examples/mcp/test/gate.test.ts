/** Tests of the gate's caps on machines alive at once and of a sign-in's renewal on use. */
import { expect, mock, test } from 'bun:test'
import { DAY_MS, HOUR_MS } from '../../../control/src/durations.ts'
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

/** A gate whose machines record each deadline they are moved to. */
function gate(vars: Record<string, string> = {}) {
  const kept: [string, number][] = []
  const MACHINE = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      keep: async (_owner: string, until: number) => {
        kept.push([id, until])
      },
    }),
  }
  const ctx = { storage: { sql: memorySql() } }
  return { g: new Gate(ctx as never, { ...vars, MACHINE } as never), kept }
}

test('the demo refuses past its machines alive at once, and says why', async () => {
  const { g } = gate({ MCP_LIVE_MACHINES: '2' })
  expect((await g.signIn('m1', 'o1', '1.1.1.1', 0)).ok).toBe(true)
  expect(g.fork('f1', 'o1', undefined, 0).ok).toBe(true)
  expect(await g.signIn('m2', 'o2', '2.2.2.2', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('Every machine the demo keeps is taken'),
  })
})

test("a fork counts against its sign-in's address", async () => {
  const { g } = gate({ MCP_ADDRESS_MACHINES: '2' })
  expect((await g.signIn('m1', 'o1', '1.1.1.1', 0)).ok).toBe(true)
  expect(g.fork('f1', 'o1', undefined, 0).ok).toBe(true)
  expect(g.fork('f2', 'o1', undefined, 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('This address holds as many machines'),
  })
  expect((await g.signIn('m2', 'o2', '2.2.2.2', 0)).ok).toBe(true)
})

test('a use moves a sign-in, its machines and its URL a day on, up to its maximum age', async () => {
  const { g, kept } = gate({ MCP_MAX_AGE_DAYS: '2' })
  const admitted = await g.signIn('m1', 'o1', '1.1.1.1', 0)
  expect(admitted).toEqual({ ok: true, until: DAY_MS })
  g.fork('f1', 'o1', undefined, 0)
  g.ready('f1')
  g.keepUrl('h', 'o1', 'm1', DAY_MS)
  // Within a step of the last use: nothing moves.
  await g.use('o1', 1000)
  expect(kept).toEqual([])
  await g.use('o1', HOUR_MS)
  expect(kept.sort()).toEqual([
    ['f1', HOUR_MS + DAY_MS],
    ['m1', HOUR_MS + DAY_MS],
  ])
  expect(g.machines('o1', DAY_MS + 1).map((m) => m.id)).toEqual(['m1', 'f1'])
  expect(g.byUrl('h', DAY_MS + 1)).toEqual({ owner: 'o1', machine: 'm1' })
  // Near its maximum age, the deadline stops there.
  await g.use('o1', DAY_MS + HOUR_MS / 2)
  expect(kept.at(-1)?.[1]).toBe(2 * DAY_MS)
  expect(g.byUrl('h', 2 * DAY_MS)).toBeNull()
})

test('a fork admitted during a renewal, and a machine that fails it, keep their deadlines', async () => {
  const { g, kept } = gate()
  await g.signIn('m1', 'o1', '1.1.1.1', 0)
  g.fork('f1', 'o1', undefined, 0)
  g.ready('f1')
  // m1's machine answers late; f1's is gone and refuses.
  let answer = () => {}
  const late = new Promise<void>((resolve) => {
    answer = resolve
  })
  ;(g as unknown as { env: { MACHINE: unknown } }).env.MACHINE = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      keep: async (_owner: string, until: number) => {
        if (id === 'f1') throw new Error('no such machine')
        await late
        kept.push([id, until])
      },
    }),
  }
  const renewal = g.use('o1', HOUR_MS)
  expect(g.fork('f2', 'o1', undefined, HOUR_MS).ok).toBe(true)
  g.ready('f2')
  answer()
  await renewal
  const deadlines = Object.fromEntries(
    g.machines('o1', HOUR_MS).map((m) => [m.id, m.until]),
  )
  expect(deadlines).toEqual({
    m1: HOUR_MS + DAY_MS,
    f1: DAY_MS,
    f2: DAY_MS,
  })
})

test('a fork left behind by a failed renewal is caught up once the sign-in is at its maximum age', async () => {
  const { g, kept } = gate({ MCP_MAX_AGE_DAYS: '2' })
  await g.signIn('m1', 'o1', '1.1.1.1', 0)
  g.fork('f1', 'o1', undefined, 0)
  g.ready('f1')
  let down = true
  ;(g as unknown as { env: { MACHINE: unknown } }).env.MACHINE = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      keep: async (_owner: string, until: number) => {
        if (id === 'f1' && down) throw new Error('unreachable')
        kept.push([id, until])
      },
    }),
  }
  // Both move at hour 12; at hour 25 the first machine reaches its maximum
  // age and the fork fails, left at hour 36.
  down = false
  await g.use('o1', 12 * HOUR_MS)
  down = true
  await g.use('o1', 25 * HOUR_MS)
  expect(g.machines('o1', 25 * HOUR_MS).map((m) => m.until)).toEqual([
    2 * DAY_MS,
    36 * HOUR_MS,
  ])
  down = false
  await g.use('o1', 26 * HOUR_MS)
  const deadlines = Object.fromEntries(
    g.machines('o1', 26 * HOUR_MS).map((m) => [m.id, m.until]),
  )
  expect(deadlines).toEqual({ m1: 2 * DAY_MS, f1: 2 * DAY_MS })
})
