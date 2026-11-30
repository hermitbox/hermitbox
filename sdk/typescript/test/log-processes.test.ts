// SPDX-License-Identifier: Apache-2.0
/** Process identity and split Unicode survive interleaving, replay and command exit. */
import { expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../src/generated/defaults.ts'
import { logs } from '../src/logs.ts'

test('sandbox logs keep each process and UTF-8 stream separate, flushing at exit while following', async () => {
  const at = 10
  const chunk = (process: string, stream: string, bytes: number[]) => ({
    at,
    process,
    stream,
    bytes: Buffer.from(bytes).toString('base64'),
  })
  const frames = [
    {
      type: 'replay',
      chunks: [
        chunk('one', 'stdout', [0xc3]),
        chunk('two', 'stdout', [65, 10]),
      ],
    },
    { type: 'chunk', chunk: chunk('one', 'stdout', [0xa9]) },
    { type: 'chunk', chunk: chunk('one', 'end', []) },
  ]
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `${frames.map((f) => JSON.stringify(f)).join('\n')}\n`,
        ),
      )
    },
  })
  const entries = logs(async () => new Response(source), { follow: true })
  try {
    expect((await entries.next()).value).toEqual({
      process: 'two',
      ts: new Date(at).toISOString(),
      stream: 'stdout',
      line: 'A',
    })
    expect((await entries.next()).value).toEqual({
      process: 'one',
      ts: new Date(at).toISOString(),
      stream: 'stdout',
      line: 'é',
    })
  } finally {
    await entries.return(undefined)
  }
})

test('since uses the initial byte timestamp of a split code point', async () => {
  const chunks = [
    {
      at: 1000,
      process: 'one',
      stream: 'stdout',
      bytes: Buffer.from([0xc3]).toString('base64'),
    },
    {
      at: 3000,
      process: 'one',
      stream: 'stdout',
      bytes: Buffer.from([0xa9, 10, 65, 10]).toString('base64'),
    },
  ]
  const read = async () =>
    new Response(`${JSON.stringify({ type: 'replay', chunks })}\n`)
  const records = await Array.fromAsync(
    logs(read, { since: new Date(2000).toISOString() }),
  )
  expect(records).toEqual([
    {
      ts: new Date(3000).toISOString(),
      process: 'one',
      stream: 'stdout',
      line: 'A',
    },
  ])
})

test("an earlier agent's chunk without a process is read under the entrypoint", async () => {
  const chunks = [
    {
      at: 1000,
      stream: 'stdout',
      bytes: Buffer.from('before\n').toString('base64'),
    },
  ]
  const read = async () =>
    new Response(`${JSON.stringify({ type: 'replay', chunks })}\n`)
  const records = await Array.fromAsync(logs(read, {}))
  expect(records).toEqual([
    {
      ts: new Date(1000).toISOString(),
      process: SDK_DEFAULTS.logProcess,
      stream: 'stdout',
      line: 'before',
    },
  ])
})

test('a replay of many short lines decodes in one pass and keeps only the tail', async () => {
  const bytes = Buffer.from(
    'x\n'.repeat(SDK_DEFAULTS.captureBytes / 2),
  ).toString('base64')
  const replay = {
    type: 'replay',
    chunks: [{ at: 1, process: 'entry', stream: 'stdout', bytes }],
  }
  const read = (tail?: number) =>
    Array.fromAsync(
      logs(
        async () => new Response(`${JSON.stringify(replay)}\n`),
        tail === undefined ? {} : { tail },
      ),
    )
  const started = performance.now()
  expect(await read(0)).toEqual([])
  const last = await read(2)
  expect(last).toHaveLength(2)
  expect(last.at(-1)).toMatchObject({ process: 'entry', line: 'x' })
  expect(await read()).toHaveLength(SDK_DEFAULTS.captureBytes / 2)
  // Quadratic slicing took minutes on a replay this size; one pass takes well under a second each.
  expect(performance.now() - started).toBeLessThan(10 * SDK_DEFAULTS.secondMs)
})
