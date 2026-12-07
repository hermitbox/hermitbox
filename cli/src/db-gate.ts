// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Asks a client of a `hermitbox db` database for the database's password before the supervisor
 * (`db-serve.ts`) carries its connection to the backend. pg-gateway answers the client's startup
 * and checks the password with SCRAM-SHA-256, the method Postgres itself defaults to, so the
 * password never crosses the socket. Once it is right, the gateway lets go of the connection, and
 * `admit` gives back the startup message for the supervisor to send to the backend, which
 * answers it as it always has. A client that never proves the password never wakes the database.
 *
 * Not for carrying the connection after that (`db-serve.ts`), nor for the bridge to a database
 * on Cloudflare (`integrations/postgres/bridge.ts`).
 */
import type { Socket } from 'node:net'
import {
  BackendMessageCode,
  type ClientParameters,
  FrontendMessageCode,
  PostgresConnection,
  type ScramSha256Data,
} from 'pg-gateway'
import { UNAUTHENTICATED_BYTES } from '../../integrations/postgres/src/wire.ts'

/** Protocol 3.0, the version every StartupMessage names (Frontend/Backend Protocol, Message
 * Formats: StartupMessage). */
const PROTOCOL_3 = 196608
/** A message's length field counts itself. */
const LENGTH_BYTES = 4
/** A typed message's header: its type byte, then its length. */
const HEADER_BYTES = 1 + LENGTH_BYTES
/** What an Authentication message asks for, after its header (Message Formats:
 * AuthenticationOk, AuthenticationCleartextPassword, AuthenticationMD5Password). */
const AUTHENTICATION_OK = 0
const AUTHENTICATION_CLEARTEXT = 3
const AUTHENTICATION_MD5 = 5
/** A PasswordMessage PGlite takes: it refuses an empty one and checks nothing else. Its type, a
 * length of 6, one character and a NUL. */
const ANY_PASSWORD = Uint8Array.of(
  FrontendMessageCode.Password,
  0,
  0,
  0,
  HEADER_BYTES + 1,
  '-'.charCodeAt(0),
  0,
)

/** A StartupMessage with the client's own parameters, as it sent them. */
export function startupMessage(params: ClientParameters): Uint8Array {
  const encoder = new TextEncoder()
  const pairs = Object.entries(params).flatMap(([key, value]) => [
    encoder.encode(`${key}\0`),
    encoder.encode(`${value}\0`),
  ])
  const body = pairs.reduce((sum, part) => sum + part.length, 0) + 1
  const message = new Uint8Array(LENGTH_BYTES * 2 + body)
  const view = new DataView(message.buffer)
  view.setInt32(0, message.length)
  view.setInt32(LENGTH_BYTES, PROTOCOL_3)
  let at = LENGTH_BYTES * 2
  for (const part of pairs) {
    message.set(part, at)
    at += part.length
  }
  return message
}

/** Runs the startup and the password exchange on `client`. Resolves with the client's startup
 * message, rebuilt, once the client has proved the password and been sent AuthenticationOk; the
 * client is then paused, and what it sends next waits in its socket for the caller. A client
 * waits for ReadyForQuery before it sends more, so nothing of its is left in the gateway. Never
 * resolves for a client that fails: pg-gateway tells it why and closes it. */
export function admit(
  client: Socket,
  scram: ScramSha256Data,
): Promise<Uint8Array> {
  return new Promise((resolve) => {
    let gated = true
    let feed: ReadableStreamDefaultController<Uint8Array> | undefined
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        feed = controller
      },
    })
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        if (gated) client.write(chunk)
      },
      // A wrong password: pg-gateway has said so and closes its side.
      close() {
        if (gated) client.end()
      },
    })
    let unauthenticated = 0
    const received = (chunk: Buffer) => {
      if (!gated) return
      // A client that has proved nothing gets no more of the supervisor's memory than this.
      unauthenticated += chunk.length
      if (unauthenticated > UNAUTHENTICATED_BYTES) {
        client.destroy()
        return
      }
      feed?.enqueue(new Uint8Array(chunk))
    }
    client.on('data', received)
    client.once('close', () => {
      if (gated) feed?.close()
    })
    const connection: PostgresConnection = new PostgresConnection(
      { readable, writable },
      {
        auth: { method: 'scram-sha-256', getScramSha256Data: () => scram },
        // pg-gateway has sent AuthenticationOk and nothing after it. Letting go here keeps its
        // own ParameterStatus and ReadyForQuery from the client: the backend sends its own.
        async onAuthenticated(state) {
          await connection.detach()
          gated = false
          client.pause()
          client.off('data', received)
          feed?.close()
          resolve(startupMessage(state.clientParams ?? { user: 'postgres' }))
        },
      },
    )
    client.resume()
  })
}

/** How the backend's answer to the startup goes on: it may ask for a password, which PGlite
 * takes whatever it is (its own user, on its own socket), and then says AuthenticationOk. The
 * client has proved the real password to the gate and been told it is in, so the supervisor
 * answers the backend's request itself and passes on what follows the backend's AuthenticationOk.
 * `answer` sends bytes to the backend; the function returned takes each chunk the backend sends
 * and gives what goes to the client. */
export function afterAuthentication(
  answer: (bytes: Uint8Array) => void,
): (chunk: Uint8Array) => Uint8Array {
  let held: Uint8Array | undefined = new Uint8Array(0)
  return (chunk) => {
    if (!held) return chunk
    const joined = new Uint8Array(held.length + chunk.length)
    joined.set(held)
    joined.set(chunk, held.length)
    let at = 0
    for (;;) {
      if (joined.length - at < HEADER_BYTES) break
      const view = new DataView(joined.buffer, joined.byteOffset + at)
      const length = view.getInt32(1)
      if (joined.length - at < 1 + length) break
      const authentication =
        joined[at] === BackendMessageCode.AuthenticationResponse
          ? view.getInt32(HEADER_BYTES)
          : undefined
      if (authentication === AUTHENTICATION_OK) {
        held = undefined
        return joined.subarray(at + 1 + length)
      }
      if (
        authentication === AUTHENTICATION_CLEARTEXT ||
        authentication === AUTHENTICATION_MD5
      ) {
        answer(ANY_PASSWORD)
        at += 1 + length
        continue
      }
      // Anything else, such as an error, is the client's to read.
      held = undefined
      return joined.subarray(at)
    }
    held = joined.subarray(at)
    return new Uint8Array(0)
  }
}
