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
  stuck: boolean | number = false,
) {
  // `stuck` as a number: that many checks give no answer, then they answer.
  let stalls = stuck === true ? Number.POSITIVE_INFINITY : Number(stuck)
  const ran: string[][] = []
  const dropped: number[] = []
  const linux = {
    name: 'agent-test',
    state: 'awake',
    wake: async () => wake,
    run: async (argv: string[], o: { timeoutMs: number }) => {
      ran.push(argv)
      if (argv[0] === 'true' && stalls > 0) {
        stalls--
        throw new Error('kwtty: aborted while opening the session')
      }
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
    retried: (seconds) => seen.push(`retried ${seconds}`),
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

test('a woken machine that gives no answer once is dropped and woken again', async () => {
  const { tools, ran, dropped, seen } = fake(
    'ok',
    { how: 'restored', evicted: false },
    1,
  )
  const output = await tools.sandbox_run.execute?.({ command: ['ls'] }, options)
  expect(output).toMatchObject({ code: 0, stdout: 'ok' })
  expect(ran).toEqual([['true'], ['true'], ['ls']])
  expect(dropped).toEqual([limits.wakeCheckMs])
  expect(seen).toContain(`retried ${limits.wakeCheckMs / 1000}`)
})

test('a woken machine that gives no answer twice is dropped and ends the answer', async () => {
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
  expect(ran).toEqual([['true'], ['true']])
  expect(dropped).toEqual([limits.wakeCheckMs, limits.wakeCheckMs])
})

test('a wake that never finishes ends the answer too', async () => {
  const linux = {
    wake: () => new Promise(() => {}),
    drop: async () => {},
  } as unknown as Linux
  const ended: string[] = []
  const calls = watched(
    linuxTools(linux, { woke: () => {}, slept: () => {}, retried: () => {} }),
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
  expect(ran).toEqual([['true'], ['true']])
})

/** A machine whose `ls` is aborted at its limit, and whose checks answer `answers` times. */
function aborting(answers: number) {
  const ran: string[][] = []
  const linux = {
    wake: async () => ({ how: 'running', evicted: false }),
    run: async (argv: string[]) => {
      ran.push(argv)
      if (argv[0] === 'true' && answers-- > 0)
        return { exitCode: 0, stdout: '', stderr: '' }
      throw new PtyError('ABORTED', 'kwtty: aborted')
    },
    drop: async () => {},
  } as unknown as Linux
  const tools = linuxTools(linux, {
    woke: () => {},
    slept: () => {},
    retried: () => {},
  })
  return { tools, ran }
}

test('a command that runs past its limit is told to the model; the machine is kept', async () => {
  const { tools, ran } = aborting(2)
  const run = tools.sandbox_run.execute?.({ command: ['ls'] }, options)
  await expect(run).rejects.toThrow('ran past')
  await expect(run).rejects.not.toBeInstanceOf(MachineStuck)
  expect(ran).toEqual([['true'], ['ls'], ['true']])
})

test('an aborted command on a machine that gives no answer ends the answer', async () => {
  const { tools, ran } = aborting(1)
  await expect(
    tools.sandbox_run.execute?.({ command: ['ls'] }, options),
  ).rejects.toBeInstanceOf(MachineStuck)
  expect(ran).toEqual([['true'], ['ls'], ['true']])
})

test('a stopped answer starts no tool and reports none', async () => {
  const { tools, ran } = fake('out')
  const seen: string[] = []
  const calls = watched(tools, {
    called: (_, name) => seen.push(`called ${name}`),
    returned: (_, name) => seen.push(`returned ${name}`),
    stuck: () => seen.push('stuck'),
  })
  const stop = new AbortController()
  stop.abort(new Error('the answer took too long'))
  await expect(
    calls.sandbox_run.execute?.(
      { command: ['ls'] },
      { ...options, abortSignal: stop.signal },
    ),
  ).rejects.toThrow('the answer took too long')
  expect(ran).toEqual([])
  expect(seen).toEqual([])
})

test('a write whose answer stops during its wake check writes nothing', async () => {
  const stop = new AbortController()
  const written: string[] = []
  const linux = {
    name: 'agent-test',
    state: 'awake',
    wake: async () => {
      stop.abort(new Error('the answer took too long'))
      return { how: 'running', evicted: false }
    },
    run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    drop: async () => {},
    files: {
      read: async () => '',
      write: async (path: string) => {
        written.push(path)
      },
    },
  } as unknown as Linux
  const tools = linuxTools(linux, {
    woke: () => {},
    slept: () => {},
    retried: () => {},
  })
  await expect(
    tools.sandbox_write.execute?.(
      { path: '/data/x', text: 'y' },
      { ...options, abortSignal: stop.signal },
    ),
  ).rejects.toThrow('the answer took too long')
  expect(written).toEqual([])
})
