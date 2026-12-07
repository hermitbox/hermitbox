/** Tests of forking an agent: the order of the steps, the rows copied page by page, and a failed copy. */
import { expect, test } from 'bun:test'
import type { Env } from '../src/env.ts'
import { forkAgent } from '../src/fork.ts'
import { POINT_TABLES } from '../src/linux/points.ts'

/** A fork made at 1, deleted at 99 unless used, and at 300 at the latest. */
const DEADLINES = { createdAt: 1, expiresAt: 99, maxAt: 300 }

function agents(options: { refuse?: string; failCopy?: boolean } = {}) {
  const calls: string[] = []
  const source = {
    forkFrom: async (point: string) => {
      calls.push(`forkFrom ${point}`)
      if (options.refuse) return { error: options.refuse }
      return {
        name: 'agent-aaaa',
        turns: 2,
        history: '[]',
        log: '[]',
      }
    },
    // Two pages for every table: the copy must follow `last` until `done`.
    forkRows: async (_point: string, table: string, after: number) => {
      calls.push(`rows ${table} ${after}`)
      return after === 0
        ? { rows: [[1]], last: 5, done: false }
        : { rows: [[2]], last: 9, done: true }
    },
    forkDone: async (to: string | null) => {
      calls.push(`done ${to}`)
    },
  }
  const target = {
    becomeFork: async (made: { id: string; name: string; maxAt: number }) => {
      calls.push(`become ${made.name} ${made.maxAt}`)
    },
    putForkRows: async (_point: string, table: string, rows: unknown[][]) => {
      if (options.failCopy) throw new Error('copy failed')
      calls.push(`put ${table} ${rows.length}`)
    },
    adoptFork: async (_point: string, expiresAt: number) => {
      calls.push(`adopt ${expiresAt}`)
    },
  }
  const env = {
    LinuxAgent: {
      idFromName: (name: string) => name,
      get: (id: string) => (id === 'parent' ? source : target),
    },
  } as unknown as Env
  return { env, calls }
}

test('a fork copies every table page by page, then adopts it and tells the parent', async () => {
  const { env, calls } = agents()
  const forked = await forkAgent(
    env,
    'parent',
    'bbbb0000111122223333444455556666',
    DEADLINES,
  )
  expect(forked).toEqual({
    ok: true,
    id: 'bbbb0000111122223333444455556666',
    name: 'agent-bbbb',
  })
  expect(calls[0]).toBe('forkFrom fork-bbbb00001111')
  expect(calls[1]).toBe('become agent-bbbb 300')
  for (const table of Object.keys(POINT_TABLES)) {
    expect(calls).toContain(`rows ${table} 0`)
    expect(calls).toContain(`rows ${table} 5`)
  }
  // The fork's own deadline, not its parent's.
  expect(calls.at(-2)).toBe('adopt 99')
  expect(calls.at(-1)).toBe('done agent-bbbb')
})

test("a parent that can't fork now is refused with its reason", async () => {
  const { env, calls } = agents({
    refuse: 'The agent is answering; fork it after.',
  })
  expect(await forkAgent(env, 'parent', 'c'.repeat(32), DEADLINES)).toEqual({
    ok: false,
    status: 409,
    error: 'The agent is answering; fork it after.',
  })
  expect(calls).toEqual([`forkFrom fork-${'c'.repeat(12)}`])
})

test('a failed copy frees the parent and fails the fork', async () => {
  const { env, calls } = agents({ failCopy: true })
  await expect(forkAgent(env, 'parent', 'd'.repeat(32), DEADLINES)).rejects.toThrow(
    'copy failed',
  )
  expect(calls.at(-1)).toBe('done null')
})
