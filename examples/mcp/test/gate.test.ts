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
