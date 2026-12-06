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
 *
 * The bridge's token rides in `Sec-WebSocket-Protocol`, never in the URL, so
 * no log of a request's address keeps it: the shape Hermitbox's agent
 * sockets use (sdk/typescript/src/agent.ts), `hermitbox` and then
 * `hermitbox-token.<token>`, with the server answering `hermitbox`.
 */

/** The subprotocol a database answers a bridge with. */
export const PROTOCOL = 'hermitbox'
const TOKEN_PROTOCOL = 'hermitbox-token.'

/** The subprotocols a bridge offers: the protocol, then its token. */
export function protocolsFor(token: string): string[] {
  return [PROTOCOL, `${TOKEN_PROTOCOL}${token}`]
}

/**
 * The token a bridge's request carries, or why it is refused. A token in the
 * query string is refused outright, so nobody comes to rely on a form that
 * puts the secret in logs.
 */
export function tokenOf(
  request: Request,
): { ok: true; token: string } | { ok: false; reason: string } {
  if (new URL(request.url).searchParams.has('token'))
    return {
      ok: false,
      reason:
        'A token goes in Sec-WebSocket-Protocol, never in the address: run bridge.ts as \\conninfo shows.',
    }
  const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '')
    .split(',')
    .map((part) => part.trim())
  const token = offered
    .find((part) => part.startsWith(TOKEN_PROTOCOL))
    ?.slice(TOKEN_PROTOCOL.length)
  if (!offered.includes(PROTOCOL) || !token)
    return {
      ok: false,
      reason: `A bridge offers the ${PROTOCOL} subprotocol and its token.`,
    }
  return { ok: true, token }
}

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
