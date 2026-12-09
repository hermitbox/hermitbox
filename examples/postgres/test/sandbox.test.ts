/** Tests of how a database's sandbox is asked a query and how its wakes are read. */
import { expect, test } from 'bun:test'
import type { Sandbox } from 'hermitbox'
import { limits } from '../src/limits.ts'
import { query, wakes } from '../src/sandbox.ts'

type Run = { command: string[]; options: Record<string, unknown> }

function box(result: Record<string, unknown>, runs: Run[] = []) {
  return {
    run: async (command: string[], options: Record<string, unknown>) => {
      runs.push({ command, options })
      return { stdout: '', code: 0, timedOut: false, durationMs: 5, ...result }
    },
  } as unknown as Sandbox
}

test('the SQL goes on psql input, never in its command line', async () => {
  const runs: Run[] = []
  const sql = "select 'a secret';"
  const answer = await query(box({ stdout: 'ok\n' }, runs), sql)
  expect(answer).toEqual({ ok: true, output: 'ok\n', ms: 5 })
  expect(runs[0]?.options.stdin).toBe(sql)
  expect(runs[0]?.command.join(' ')).not.toContain('secret')
  expect(runs[0]?.options.env).toMatchObject({
    PGOPTIONS: `-c statement_timeout=${limits.statementMs}`,
  })
})

test('a failed or timed-out query says so, and long output is cut', async () => {
  expect((await query(box({ code: 3, stdout: 'ERROR' }), 'x')).ok).toBe(false)
  const slow = await query(box({ timedOut: true, code: null }), 'x')
  expect(slow.ok).toBe(false)
  expect(slow.output).toContain(`Stopped after ${limits.commandS} s.`)
  const long = await query(
    box({ stdout: 'x'.repeat(limits.outputChars * 2) }),
    'x',
  )
  expect(long.output.length).toBeLessThan(limits.outputChars + 5)
})

function events(
  list: { id: string; at: string; kind: string; data?: object }[],
) {
  const asked: (string | undefined)[] = []
  const sandbox = {
    async *events(options: { since?: string }) {
      asked.push(options.since)
      for (const e of list)
        if (!options.since || e.at >= options.since) yield { data: {}, ...e }
    },
  } as unknown as Sandbox
  return { sandbox, asked }
}

test('wakes are read once each, with what woke the sandbox', async () => {
  const at = '2026-12-09T12:33:03.200Z'
  const { sandbox, asked } = events([
    {
      id: '7',
      at,
      kind: 'sandbox.woken',
      data: { source: 'edge', tier: 'booted', durationMs: 515 },
    },
    { id: '8', at, kind: 'sandbox.idle_slept' },
  ])
  const first = await wakes(sandbox)
  expect(first.wakes).toEqual([
    { at, by: 'connection', tier: 'booted', ms: 515 },
  ])
  expect(first.cursor).toEqual({ at, id: 8 })
  // Hermitbox keeps microseconds, so the same millisecond comes back: the id drops it.
  const again = await wakes(sandbox, first.cursor)
  expect(again.wakes).toEqual([])
  expect(again.cursor).toEqual(first.cursor)
  expect(asked).toEqual([undefined, at])
})
