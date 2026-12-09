// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A push request's body, held to the push limit both as it arrives and, for
 * a gzip body, as it is decompressed, so a small body can't make a large one
 * in memory.
 *
 * It is not for reading what the body says (`pkt.ts`).
 */
import { concat } from './pkt.ts'

/** Reads `stream` until it ends or passes `most` bytes, then stops it. */
async function readAtMost(stream: ReadableStream<Uint8Array>, most: number) {
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    size += next.value.length
    parts.push(next.value)
    if (size > most) {
      await reader.cancel().catch(() => undefined)
      return { body: concat(parts), whole: false }
    }
  }
  return { body: concat(parts), whole: true }
}

/** Reads a request body, refusing one past `most` bytes, before and after a
 * gzip body is decompressed. */
export async function readBody(request: Request, most: number) {
  if (!request.body) return { body: new Uint8Array(), whole: true }
  const sent = await readAtMost(request.body, most)
  if (!sent.whole || request.headers.get('content-encoding') !== 'gzip')
    return sent
  return readAtMost(
    new Blob([sent.body as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(new DecompressionStream('gzip')),
    most,
  )
}
