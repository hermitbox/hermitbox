// SPDX-License-Identifier: Apache-2.0
/**
 * What a client may send a Postgres listener on a host before it has proved the password, and
 * the connection that holds it to that. The gateway that checks the password (pg-gateway) logs
 * and drops a connection whose first bytes it can't read, so a client that knows nothing could
 * fill a log with a few bytes a time; and it holds a message until as many bytes as it declares
 * have come. `Unauthenticated` reads the startup phase itself (Frontend/Backend Protocol, Message
 * Flow: Start-up) and lets through only whole messages the gateway reads: an SSL request, a
 * protocol 3.0 startup message, then password messages, within `UNAUTHENTICATED_BYTES` in all.
 * Anything else closes the connection without a word. A GSSAPI encryption request is answered
 * as Postgres answers one it doesn't offer. A cancel request is closed too: the gateway has no
 * cancel.
 *
 * `guarded` makes the gateway's connection over a socket through that check; the bridge
 * (`bridge.ts`) and `hermitbox db`'s supervisor (`cli/src/db-gate.ts`) both use it. Not for
 * anything after authentication.
 */
import type { Socket } from 'node:net'
import {
  FrontendMessageCode,
  PostgresConnection,
  type PostgresConnectionOptions,
} from 'pg-gateway'
import { MAX_STARTUP_BYTES, UNAUTHENTICATED_BYTES } from './src/wire.ts'

/** Codes an untyped startup-phase message carries after its length (Message Formats:
 * SSLRequest, GSSENCRequest, CancelRequest, StartupMessage's protocol 3.0). */
export const SSL_REQUEST = 80877103
export const GSSENC_REQUEST = 80877104
export const CANCEL_REQUEST = 80877102
export const PROTOCOL_3 = 196608
/** A message's length field counts itself; an untyped one has a code after it. */
const LENGTH_BYTES = 4
const UNTYPED_MIN = LENGTH_BYTES * 2
/** What a server that offers no GSSAPI encryption answers a GSSENCRequest: one byte, N. */
const NO_GSSENC = Uint8Array.of('N'.charCodeAt(0))

/** What to do with a chunk a client sent before authenticating. */
export type Checked =
  | { ok: true; pass: Uint8Array; reply?: Uint8Array }
  | { ok: false }

export class Unauthenticated {
  #held = new Uint8Array(0)
  #total = 0
  #started = false

  /** Takes the client's next chunk. Says which whole messages go on to the gateway, and an
   * answer to send the client, or that the connection is to close. */
  check(chunk: Uint8Array): Checked {
    this.#total += chunk.length
    if (this.#total > UNAUTHENTICATED_BYTES) return { ok: false }
    const bytes = new Uint8Array(this.#held.length + chunk.length)
    bytes.set(this.#held)
    bytes.set(chunk, this.#held.length)
    const pass: Uint8Array[] = []
    let reply: Uint8Array | undefined
    let at = 0
    for (;;) {
      const view = new DataView(bytes.buffer, bytes.byteOffset + at)
      const left = bytes.length - at
      if (!this.#started) {
        // The length comes first, and is refused as soon as it has come.
        if (left < LENGTH_BYTES) break
        const length = view.getInt32(0)
        if (length < UNTYPED_MIN || length > MAX_STARTUP_BYTES)
          return { ok: false }
        if (left < UNTYPED_MIN) break
        const code = view.getInt32(LENGTH_BYTES)
        if (code === GSSENC_REQUEST) {
          if (length !== UNTYPED_MIN) return { ok: false }
          reply = NO_GSSENC
        } else if (code === SSL_REQUEST) {
          if (length !== UNTYPED_MIN) return { ok: false }
        } else if (code !== PROTOCOL_3) return { ok: false }
        if (left < length) break
        const message = bytes.subarray(at, at + length)
        if (code === PROTOCOL_3) {
          if (!wellFormedStartup(message)) return { ok: false }
          this.#started = true
        }
        if (code !== GSSENC_REQUEST) pass.push(message)
        at += length
        continue
      }
      // After the startup message, until the password is proved, the client sends password
      // messages alone (SASLInitialResponse and SASLResponse are 'p' too).
      if (left < 1 + LENGTH_BYTES) break
      if (bytes[at] !== FrontendMessageCode.Password) return { ok: false }
      const length = view.getInt32(1)
      if (length < LENGTH_BYTES) return { ok: false }
      if (left < 1 + length) break
      pass.push(bytes.subarray(at, at + 1 + length))
      at += 1 + length
    }
    this.#held = bytes.slice(at)
    const joined = new Uint8Array(
      pass.reduce((sum, part) => sum + part.length, 0),
    )
    let to = 0
    for (const part of pass) {
      joined.set(part, to)
      to += part.length
    }
    return { ok: true, pass: joined, reply }
  }
}

/** A startup message's parameters are NUL-terminated names and values, then one more NUL. */
function wellFormedStartup(message: Uint8Array) {
  const body = message.subarray(UNTYPED_MIN)
  if (body.length === 0 || body[body.length - 1] !== 0) return false
  let strings = 0
  for (const byte of body.subarray(0, -1)) if (byte === 0) strings++
  return strings % 2 === 0
}

/** How much of a client's messages the gateway may have waiting before the socket is paused:
 * a client that sends faster than the gateway reads waits in its own socket, not the listener's
 * memory. */
const READ_AHEAD_BYTES = 64 * 1024

/** The gateway's reads from `socket`: `push` queues what the client sent and pauses the socket
 * once `READ_AHEAD_BYTES` wait; the gateway reading them resumes it. After `close`, nothing
 * resumes it, so a caller that takes the socket back has it paused. */
export function socketReadable(socket: Socket) {
  let feed: ReadableStreamDefaultController<Uint8Array> | undefined
  let open = true
  const readable = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        feed = controller
      },
      pull() {
        if (open) socket.resume()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: READ_AHEAD_BYTES }),
  )
  return {
    readable,
    push(bytes: Uint8Array) {
      if (!open || !feed) return
      feed.enqueue(bytes)
      if ((feed.desiredSize ?? 0) <= 0) socket.pause()
    },
    close() {
      if (!open) return
      open = false
      feed?.close()
    },
  }
}

/** The gateway's writes to `socket`, while `live` says they are still its: each write waits
 * until the socket has taken it (`drain`) or closed, so a client that reads slowly holds the
 * gateway back rather than filling the listener's memory with answers it hasn't read. */
export function socketWritable(socket: Socket, live: () => boolean) {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      if (!live() || socket.destroyed || socket.write(chunk)) return
      return new Promise<void>((resolve) => {
        const done = () => {
          socket.off('drain', done)
          socket.off('close', done)
          resolve()
        }
        socket.once('drain', done)
        socket.once('close', done)
      })
    },
    close() {
      if (live()) socket.end()
    },
    abort() {
      if (live()) socket.destroy()
    },
  })
}

/** The gateway's connection over `socket`, which sees only what `Unauthenticated` passes until
 * the client is authenticated, and everything after. `release` stops feeding it (for a caller
 * that detaches and carries the socket itself); the socket is then paused. */
export function guarded(socket: Socket, options: PostgresConnectionOptions) {
  const check = new Unauthenticated()
  let released = false
  const feed = socketReadable(socket)
  const writable = socketWritable(socket, () => !released)
  const connection = new PostgresConnection(
    { readable: feed.readable, writable },
    options,
  )
  const received = (chunk: Buffer) => {
    if (released) return
    if (connection.isAuthenticated) {
      feed.push(new Uint8Array(chunk))
      return
    }
    const checked = check.check(new Uint8Array(chunk))
    if (!checked.ok) {
      socket.destroy()
      return
    }
    if (checked.reply) socket.write(checked.reply)
    if (checked.pass.length) feed.push(checked.pass)
  }
  socket.on('data', received)
  // A client that resets its connection ends it, not the listener: without a listener, the
  // socket's error would be thrown and take every other client with it.
  socket.on('error', () => socket.destroy())
  socket.once('close', () => {
    if (!released) feed.close()
  })
  socket.resume()
  return {
    connection,
    release() {
      released = true
      feed.close()
      socket.pause()
      socket.off('data', received)
    },
  }
}
