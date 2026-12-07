/** Tests of the model's tools: the SDK's names and shapes, bounded output, and the wakes they report. */
import { expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import { PtyError } from 'unkernel/web'
import { limits } from '../src/limits.ts'
import type { Linux, Wake } from '../src/linux/linux.ts'
import { bound, linuxTools, MachineStuck, watched } from '../src/tools.ts'

const options = { toolCallId: 'c', messages: [], context: {} }

function fake(
  stdout = '',
  wake: Wake = { how: 'running', evicted: false },
  stuck = false,
) {
  const ran: string[][] = []
  const dropped: number[] = []
  const linux = {
    name: 'agent-test',
    state: 'awake',
    wake: async () => wake,
    run: async (argv: string[], o: { timeoutMs: number }) => {
      ran.push(argv)
      if (stuck) throw new Error('kwtty: aborted while opening the session')
      if (argv[0] === 'true') expect(o.timeoutMs).toBe(limits.wakeCheckMs)
      return { exitCode: 0, stdout, stderr: 'warn' }
    },
    drop: async (ms: number) => {
      dropped.push(ms)
    },
    sleep: async () => ({ bytes: 5 }),
    snapshot: async (id: string) => ({ id, bytes: 5 }),
    files: { read: async () => stdout, write: async () => {} },
  } as unknown as Linux
  const seen: string[] = []
  const tools = linuxTools(linux, {
    woke: (w) => seen.push(`woke ${w.how}`),
    slept: (b) => seen.push(`slept ${b}`),
  })
  return { tools, ran, seen, dropped }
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
  expect(ran).toEqual([['true'], ['sh', '-c', 'yes']])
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

test('a machine is checked with one command before each call', async () => {
  const { tools, ran } = fake('', { how: 'restored', evicted: false })
  await tools.sandbox_run.execute?.({ command: ['ls'] }, options)
  expect(ran).toEqual([['true'], ['ls']])
})

test('a woken machine that gives no answer is dropped and ends the answer', async () => {
  const { tools, ran, dropped } = fake(
    '',
    { how: 'restored', evicted: false },
    true,
  )
  const ended: string[] = []
  const calls = watched(tools, {
    called: () => {},
    returned: () => {},
    stuck: (error) => ended.push(error.message),
  })
  const run = calls.sandbox_run.execute?.({ command: ['ls'] }, options)
  await expect(run).rejects.toBeInstanceOf(MachineStuck)
  expect(ran).toEqual([['true']])
  expect(dropped).toEqual([limits.wakeCheckMs])
})

test('a wake that never finishes ends the answer too', async () => {
  const linux = {
    wake: () => new Promise(() => {}),
    drop: async () => {},
  } as unknown as Linux
  const ended: string[] = []
  const calls = watched(
    linuxTools(linux, { woke: () => {}, slept: () => {} }),
    { called: () => {}, returned: () => {}, stuck: (e) => ended.push(e.message) },
  )
  const realTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((f: () => void) => realTimeout(f, 0)) as typeof setTimeout
  try {
    await expect(
      calls.sandbox_run.execute?.({ command: ['ls'] }, options),
    ).rejects.toBeInstanceOf(MachineStuck)
  } finally {
    globalThis.setTimeout = realTimeout
  }
  expect(ended[0]).toContain('stopped answering')
  expect(ended[0]).toContain('stopped answering')
  expect(ended[0]).toContain('delete the agent')
})

test('calls made together share one wake check and its failure', async () => {
  const { tools, ran } = fake('', { how: 'restored', evicted: false }, true)
  const both = await Promise.allSettled([
    tools.sandbox_run.execute?.({ command: ['ls'] }, options),
    tools.sandbox_write.execute?.({ path: '/data/x', text: 'y' }, options),
  ])
  expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected'])
  expect(ran).toEqual([['true']])
})

test('a command whose session never opened ends the answer', async () => {
  const ran: string[][] = []
  const linux = {
    wake: async () => ({ how: 'running', evicted: false }),
    run: async (argv: string[]) => {
      ran.push(argv)
      if (argv[0] === 'true') return { exitCode: 0, stdout: '', stderr: '' }
      throw new PtyError('ABORTED', 'kwtty: aborted while opening the session')
    },
    drop: async () => {},
  } as unknown as Linux
  const tools = linuxTools(linux, { woke: () => {}, slept: () => {} })
  await expect(
    tools.sandbox_run.execute?.({ command: ['ls'] }, options),
  ).rejects.toBeInstanceOf(MachineStuck)
  expect(ran).toEqual([['true'], ['ls']])
})
