// SPDX-License-Identifier: Apache-2.0
/** Exercise task admission, preview allocation, output bounds and cancellation with a local fixture. */
import { expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../src/generated/defaults.ts'
import type { Sandbox } from '../src/handles.ts'
import { sandboxTools } from '../src/model-tools.ts'

const status = {
  code: 0,
  durationMs: 1,
  killed: false,
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
}
const approved = ['project-test', '--offline']
function fixture() {
  const commands: string[][] = []
  let killed = 0
  const proc = {
    id: 'p1',
    kill: async () => {
      killed++
    },
    async *events() {
      yield {
        type: 'output',
        stream: 'stdout',
        bytes: Buffer.from(
          'a'.repeat(SDK_DEFAULTS.fileChunkBytes + 4),
        ).toString('base64'),
      }
      yield { type: 'exit', result: status }
    },
  }
  const box = {
    spawn: async (argv: string[]) => {
      commands.push(argv)
      return proc
    },
    expose: async (port: number) => new URL(`http://preview.test/${port}`).href,
  } as unknown as Sandbox
  return { box, commands, proc, killed: () => killed }
}
test('only selected project commands and preview ports can run, and command output is bounded', async () => {
  const { box, commands } = fixture()
  const options = { commands: [approved], ports: [8080] }
  for (const opts of [
    {},
    { ...options, readOnly: true },
    { ...options, cwd: 'project' },
  ]) {
    const tools = sandboxTools(box, opts)
    expect(tools).not.toHaveProperty('sandbox_run')
    expect(tools).not.toHaveProperty('sandbox_expose')
  }
  const tools = sandboxTools(box, options)
  expect(
    await tools.sandbox_run!.execute({ command: ['other'] }),
  ).toHaveProperty('error')
  expect(await tools.sandbox_expose!.execute({ port: 3000 })).toHaveProperty(
    'error',
  )
  expect(await tools.sandbox_expose!.execute({ port: 8080 })).toEqual({
    url: 'http://preview.test/8080',
  })
  expect(
    await tools.sandbox_output!.execute({ process: 'elsewhere' }),
  ).toHaveProperty('error')
  expect(await tools.sandbox_start!.execute({ command: approved })).toEqual({
    id: 'p1',
  })
  const result = await tools.sandbox_output!.execute({ process: 'p1' })
  expect(result).toMatchObject({
    id: 'p1',
    code: 0,
    truncated: true,
    stdout: 'a'.repeat(SDK_DEFAULTS.fileChunkBytes),
  })
  expect(await tools.sandbox_run!.execute({ command: approved })).toMatchObject(
    {
      ...(result as object),
      code: 0,
    },
  )
  expect(commands).toEqual([approved, approved])
})
test('cancellation during a pending spawn terminates that exact command', async () => {
  const { box, proc, killed } = fixture()
  const pending = Promise.withResolvers<typeof proc>()
  Object.assign(box, { spawn: () => pending.promise })
  const tools = sandboxTools(box, { commands: [approved] })
  const abort = new AbortController()
  const run = tools.sandbox_run!.execute({ command: approved }, abort.signal)
  abort.abort()
  pending.resolve(proc)
  expect(await run).toHaveProperty('error')
  expect(killed()).toBe(1)
})

test('the Vercel adapter streams bounded output before the command exits', async () => {
  const { box } = fixture()
  const { hermitboxTools } = await import('../src/ai.ts')
  const tool = hermitboxTools(box, { commands: [approved] }).sandbox_run
  if (!tool?.execute) throw new Error('Missing project task tool')
  const result = tool.execute(
    { command: approved },
    { toolCallId: 'task', messages: [], context: {} },
  )
  if (
    !result ||
    typeof result !== 'object' ||
    !(Symbol.asyncIterator in result)
  )
    throw new Error('The task tool did not expose streaming output')
  const frames = []
  for await (const frame of result) frames.push(frame)
  expect(frames).toEqual([
    {
      id: 'p1',
      stream: 'stdout',
      data: 'a'.repeat(SDK_DEFAULTS.fileChunkBytes),
    },
    expect.objectContaining({ id: 'p1', code: 0, truncated: true }),
  ])
})

test('closing a framework stream before exit stops the admitted project task', async () => {
  const { box, killed } = fixture()
  const tool = sandboxTools(box, { commands: [approved] }).sandbox_run!
  const frames = tool.stream({ command: approved })
  expect((await frames.next()).value).toHaveProperty('stream', 'stdout')
  await frames.return(undefined)
  expect(killed()).toBe(1)
})

test('aborting after the terminal result leaves the completed process alone', async () => {
  const { box, killed } = fixture()
  const tool = sandboxTools(box, { commands: [approved] }).sandbox_run!
  const abort = new AbortController()
  const frames = tool.stream({ command: approved }, abort.signal)
  expect((await frames.next()).value).toHaveProperty('stream', 'stdout')
  expect((await frames.next()).value).toHaveProperty('code', 0)
  abort.abort()
  expect((await frames.next()).done).toBe(true)
  expect(killed()).toBe(0)
})
