/** Tests of the model's tools: the SDK's names and shapes, bounded output, and the wakes they report. */
import { expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import type { Linux, Wake } from '../src/linux/linux.ts'
import { bound, linuxTools } from '../src/tools.ts'

const options = { toolCallId: 'c', messages: [], context: {} }

function fake(stdout = '', wake: Wake = { how: 'running', evicted: false }) {
  const ran: string[][] = []
  const linux = {
    name: 'agent-test',
    state: 'awake',
    wake: async () => wake,
    run: async (argv: string[]) => {
      ran.push(argv)
      return { exitCode: 0, stdout, stderr: 'warn' }
    },
    sleep: async () => ({ bytes: 5 }),
    snapshot: async () => ({ id: 'agent-test-snap-1', bytes: 5 }),
    files: { read: async () => stdout, write: async () => {} },
  } as unknown as Linux
  const seen: string[] = []
  const tools = linuxTools(linux, {
    woke: (w) => seen.push(`woke ${w.how}`),
    slept: (b) => seen.push(`slept ${b}`),
  })
  return { tools, ran, seen }
}

test('has the SDK tool names', () => {
  expect(Object.keys(fake().tools).sort()).toEqual([
    'sandbox_read',
    'sandbox_run',
    'sandbox_sleep',
    'sandbox_snapshot',
    'sandbox_wake',
    'sandbox_write',
  ])
})

test('bound cuts at a byte limit without splitting a character', () => {
  expect(bound('abc', 3)).toEqual({ text: 'abc', truncated: false })
  expect(bound('aé', 2)).toEqual({ text: 'a', truncated: true })
})

test('sandbox_run runs the vector and bounds both streams together', async () => {
  const big = 'x'.repeat(SDK_DEFAULTS.fileChunkBytes + 10)
  const { tools, ran } = fake(big)
  const out = (await tools.sandbox_run.execute?.(
    { command: ['sh', '-c', 'yes'] },
    options,
  )) as { stdout: string; stderr: string; truncated: boolean; code: number }
  expect(ran).toEqual([['sh', '-c', 'yes']])
  expect(out.stdout.length).toBe(SDK_DEFAULTS.fileChunkBytes)
  expect(out.stderr).toBe('')
  expect(out.truncated).toBe(true)
  expect(out.code).toBe(0)
})

test('a tool that wakes the Linux reports how', async () => {
  const { tools, seen } = fake('', { how: 'restored', evicted: true })
  await tools.sandbox_read.execute?.({ path: '/data/x' }, options)
  expect(seen).toEqual(['woke restored'])
})

test('sandbox_run rejects an empty command', () => {
  const schema = fake().tools.sandbox_run.inputSchema as unknown as {
    safeParse(v: unknown): { success: boolean }
  }
  expect(schema.safeParse({ command: [] }).success).toBe(false)
})

test('sandbox_sleep reports what it stored', async () => {
  const { tools, seen } = fake()
  const out = await tools.sandbox_sleep.execute?.({}, options)
  expect(seen).toEqual(['slept 5'])
  expect(out).toEqual({ id: 'agent-test', state: 'awake' })
})
