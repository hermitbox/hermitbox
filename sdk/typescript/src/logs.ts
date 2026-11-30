// SPDX-License-Identifier: Apache-2.0
/** Decode each managed process independently while bounding pending lines across a sandbox. */
import type { components } from './generated/api.ts'
import { SDK_DEFAULTS } from './generated/defaults.ts'
import { HermitboxError, ndjson } from './transport.ts'

export type LogsOptions = { tail?: number; since?: string; follow?: boolean }
type Stream = 'stdout' | 'stderr'
export type LogRecord =
  | { process: string; ts: string; stream: Stream; line: string }
  | { event: 'gap'; reason: string }
type Frame = components['schemas']['AgentLogFrame']
type Chunk = Extract<Frame, { type: 'chunk' }>['chunk']
type Pending = {
  process: string
  stream: Stream
  at: number
  text: string
  beginning: boolean
  decoder: TextDecoder
}
const gap = (): LogRecord => ({
  event: 'gap',
  reason: 'Agent log history or subscriber output was truncated',
})

export async function* decodeLogFrames(
  frames: AsyncIterable<Frame>,
  options: LogsOptions,
): AsyncGenerator<LogRecord> {
  if (
    options.tail !== undefined &&
    (!Number.isSafeInteger(options.tail) || options.tail < 0)
  )
    throw new TypeError('tail is a non-negative integer')
  const since =
    options.since === undefined
      ? Number.NEGATIVE_INFINITY
      : Date.parse(options.since)
  if (Number.isNaN(since)) throw new TypeError('since is a timestamp')

  const channels = new Map<string, Pending>()
  let buffered = 0
  const key = (process: string, stream: Stream) => `${process}/${stream}`
  const line = (item: Pending, text: string): LogRecord[] =>
    item.at >= since
      ? [
          {
            process: item.process,
            ts: new Date(item.at).toISOString(),
            stream: item.stream,
            line: text,
          },
        ]
      : []
  function flush(channel: string): LogRecord[] {
    const item = channels.get(channel)
    if (!item) return []
    channels.delete(channel)
    buffered -= item.text.length
    const text = item.text + item.decoder.decode()
    return text ? line(item, text) : []
  }
  function read(chunk: Chunk): LogRecord[] {
    // An earlier agent's chunk names no process.
    const owner = chunk.process ?? SDK_DEFAULTS.logProcess
    if (chunk.stream === 'end')
      return [...flush(key(owner, 'stdout')), ...flush(key(owner, 'stderr'))]
    if (chunk.stream === 'gap') {
      flush(key(owner, 'stdout'))
      flush(key(owner, 'stderr'))
      return [gap()]
    }
    if (chunk.stream !== 'stdout' && chunk.stream !== 'stderr')
      throw new HermitboxError(0, 'agent_protocol', 'Unknown log stream')
    const channel = key(owner, chunk.stream)
    const item = channels.get(channel) ?? {
      process: owner,
      stream: chunk.stream,
      at: chunk.at,
      text: '',
      beginning: true,
      decoder: new TextDecoder(),
    }
    channels.set(channel, item)
    buffered -= item.text.length
    const bytes = Uint8Array.from(atob(chunk.bytes), (c) => c.charCodeAt(0))
    if (bytes.length) {
      if (item.beginning) item.at = chunk.at
      item.beginning = bytes.at(-1) === 10
    }
    item.text += item.decoder.decode(bytes, { stream: true })
    const out: LogRecord[] = []
    // One pass over the text, cut once at the end: a chunk can hold many short lines.
    let start = 0
    let end = item.text.indexOf('\n')
    while (end >= 0 || item.text.length - start >= SDK_DEFAULTS.captureBytes) {
      const size =
        end < 0
          ? SDK_DEFAULTS.captureBytes
          : Math.min(end - start, SDK_DEFAULTS.captureBytes)
      out.push(
        ...line(item, item.text.slice(start, start + size).replace(/\r$/, '')),
      )
      start += size + Number(end >= 0 && end - start === size)
      item.at = chunk.at
      end = item.text.indexOf('\n', start)
    }
    item.text = item.text.slice(start)
    buffered += item.text.length
    // A sandbox can have 256 active processes. A lost exit frame or many unterminated lines
    // must not make a long-running subscriber retain every channel it has seen.
    while (buffered > SDK_DEFAULTS.captureBytes || channels.size > 512) {
      const oldest = channels.keys().next().value
      if (oldest === undefined) break
      out.push(...flush(oldest))
    }
    return out
  }
  function finish(): LogRecord[] {
    return [...channels.keys()].flatMap(flush)
  }
  for await (const frame of frames) {
    if (frame.type === 'replay') {
      // Records are yielded as they decode, or with a tail only the newest kept, so a replay
      // of many short lines never holds them all.
      const tail = options.tail
      const kept: LogRecord[] = []
      const keep = function* (records: LogRecord[]) {
        if (tail === undefined) {
          yield* records
          return
        }
        if (tail === 0) return
        kept.push(...records)
        if (kept.length > 2 * tail) kept.splice(0, kept.length - tail)
      }
      for (const chunk of frame.chunks) yield* keep(read(chunk))
      if (!options.follow) yield* keep(finish())
      if (tail) yield* kept.slice(-tail)
    } else if (frame.type === 'chunk') yield* read(frame.chunk)
    else {
      channels.clear()
      buffered = 0
      yield gap()
    }
  }
  if (options.follow) yield* finish()
}

export async function* logs(
  read: () => Promise<Response>,
  options: LogsOptions,
): AsyncGenerator<LogRecord> {
  async function* frames() {
    yield* ndjson<Frame>(await read())
  }
  yield* decodeLogFrames(frames(), options)
}
