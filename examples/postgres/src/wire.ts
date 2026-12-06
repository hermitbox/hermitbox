// SPDX-License-Identifier: Apache-2.0
/**
 * Postgres's wire protocol over a WebSocket, between the bridge in a sandbox
 * (`bridge.ts`) and a database's Durable Object.
 *
 * Each WebSocket message is one or more whole frontend messages, as a client
 * sent them after startup; the answer is the backend's bytes for all of them.
 * The bridge holds a client's messages until one that the client waits on
 * (`SENDS_AT`), so an extended query (Parse, Bind, Execute, Sync) costs one
 * round trip, not four.
 *
 * Startup and authentication never cross: the bridge answers them itself.
 */

/** Frontend message types, from Postgres's protocol documentation (Message Formats). */
export const FRONTEND = {
  query: 'Q'.charCodeAt(0),
  sync: 'S'.charCodeAt(0),
  flush: 'H'.charCodeAt(0),
  terminate: 'X'.charCodeAt(0),
} as const

/**
 * After one of these a client waits for an answer, so the bridge sends what
 * it holds. Terminate is not one: the bridge closes that client's connection
 * itself, and the database never answers it.
 */
export const SENDS_AT = new Set<number>([
  FRONTEND.query,
  FRONTEND.sync,
  FRONTEND.flush,
])

/** A frontend message's length field counts itself and the body, not the type byte. */
const HEADER_BYTES = 5

/** The whole messages in `bytes`, in order; a partial message at the end is an error. */
export function messages(bytes: Uint8Array): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Uint8Array[] = []
  for (let at = 0; at < bytes.length; ) {
    if (at + HEADER_BYTES > bytes.length)
      throw new Error('a frame ends inside a message header')
    const end = at + 1 + view.getInt32(at + 1)
    if (end > bytes.length || end < at + HEADER_BYTES)
      throw new Error('a frame ends inside a message')
    out.push(bytes.subarray(at, end))
    at = end
  }
  return out
}

/** Joins byte arrays into one. */
export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0),
  )
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** What a database needs to answer a frame: PGlite's raw protocol call. */
export type Backend = {
  execProtocolRaw(message: Uint8Array): Promise<Uint8Array>
}

/**
 * The backend's answer to one frame. Terminate closes the client's
 * connection only: the database and its one backend stay up.
 */
export async function answer(
  backend: Backend,
  frame: Uint8Array,
): Promise<Uint8Array> {
  const out: Uint8Array[] = []
  for (const message of messages(frame)) {
    if (message[0] === FRONTEND.terminate) continue
    // A copy: PGlite answers with a view of its own buffer, which the next
    // call writes over.
    out.push((await backend.execProtocolRaw(message)).slice())
  }
  return concat(out)
}
