// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Gives each client connection its own prepared statement and portal names. Every connection to a
 * `hermitbox db` database shares its one Postgres backend, where two clients that both prepare
 * `P0` (Bun's client, pgx and Prisma name theirs so) would collide. The supervisor passes each
 * client's messages through `Names`, which prefixes every non-empty name with the connection's
 * own, and deallocates the connection's statements when it closes. The unnamed statement and
 * portal are left as they are: a client uses them within one Sync.
 *
 * On the way, a COPY FROM STDIN becomes Postgres's own refusal, with the guard the Durable Object
 * backend uses (`examples/postgres/src/wire.ts`): PGlite 0.3.15 hangs on one, and every other
 * connection with it.
 *
 * Message layouts are Postgres's (Frontend/Backend Protocol, Message Formats). Not for the
 * backend's answers, which carry no statement names.
 */
import { guard } from '../../examples/postgres/src/wire.ts'

/** Message codes in an untyped startup-phase message, from Postgres's protocol documentation. */
const SSL_REQUEST = 80877103
const GSSENC_REQUEST = 80877104
const CANCEL_REQUEST = 80877102
/** A typed message's header: its type byte, then its length, which counts itself. */
const HEADER_BYTES = 5
const LENGTH_BYTES = 4
/** Postgres refuses a startup packet longer than this (`MAX_STARTUP_PACKET_LENGTH`, in
 * `src/include/libpq/pqcomm.h`). */
const MAX_STARTUP_BYTES = 10000

const code = (letter: string) => letter.charCodeAt(0)
const PARSE = code('P')
const BIND = code('B')
const DESCRIBE = code('D')
const CLOSE = code('C')
const EXECUTE = code('E')
const STATEMENT = code('S')

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class Names {
  readonly #prefix: string
  /** Bytes received and not yet a whole message, as they came: a long message is copied once,
   * when its last chunk arrives, not again with every chunk before it. */
  #chunks: Uint8Array[] = []
  #size = 0
  #started = false
  /** The prefixed names of the statements this connection prepared and has not closed. */
  readonly statements = new Set<string>()

  constructor(prefix: string) {
    this.#prefix = prefix
  }

  /** Takes a chunk from the client and returns the whole messages in it, renamed; a message cut
   * at the chunk's end waits for the next chunk. */
  push(chunk: Uint8Array): Uint8Array {
    if (chunk.length) {
      this.#chunks.push(chunk)
      this.#size += chunk.length
    }
    const out: Uint8Array[] = []
    for (;;) {
      if (!this.#started) {
        if (this.#size < LENGTH_BYTES * 2) break
        const head = new DataView(this.#peek(LENGTH_BYTES * 2).buffer)
        const length = head.getInt32(0)
        if (length < LENGTH_BYTES * 2 || length > MAX_STARTUP_BYTES)
          throw new Error(`A startup message cannot be ${length} bytes`)
        if (this.#size < length) break
        const kind = head.getInt32(LENGTH_BYTES)
        // The startup message ends the untyped phase; an SSL or GSS request comes before it.
        if (kind !== SSL_REQUEST && kind !== GSSENC_REQUEST)
          this.#started = true
        if (kind === CANCEL_REQUEST) this.#started = false
        out.push(this.#take(length))
        continue
      }
      if (this.#size < HEADER_BYTES) break
      const length = new DataView(this.#peek(HEADER_BYTES).buffer).getInt32(1)
      // The length counts itself, so a message is never shorter than it.
      if (length < LENGTH_BYTES)
        throw new Error(`A message cannot be ${length} bytes`)
      if (this.#size < 1 + length) break
      // PGlite 0.3.15 cannot take COPY FROM STDIN; Postgres refuses it instead (`guard`).
      out.push(this.#rename(guard(this.#take(1 + length))))
    }
    return join(out)
  }

  /** The first `count` received bytes, copied, left in place. */
  #peek(count: number) {
    const out = new Uint8Array(count)
    let at = 0
    for (const chunk of this.#chunks) {
      if (at === count) break
      const part = chunk.subarray(0, count - at)
      out.set(part, at)
      at += part.length
    }
    return out
  }

  /** The first `count` received bytes, taken out: one copy, or none when one chunk holds them. */
  #take(count: number) {
    const first = this.#chunks[0] as Uint8Array
    if (first.length >= count) {
      this.#chunks[0] = first.subarray(count)
      if (!this.#chunks[0].length) this.#chunks.shift()
      this.#size -= count
      return first.subarray(0, count)
    }
    const out = new Uint8Array(count)
    let at = 0
    while (at < count) {
      const chunk = this.#chunks[0] as Uint8Array
      const part = chunk.subarray(0, count - at)
      out.set(part, at)
      at += part.length
      if (part.length === chunk.length) this.#chunks.shift()
      else this.#chunks[0] = chunk.subarray(part.length)
    }
    this.#size -= count
    return out
  }

  #name(name: string) {
    return name === '' ? '' : `${this.#prefix}${name}`
  }

  #rename(message: Uint8Array): Uint8Array {
    const type = message[0]
    const body = message.subarray(HEADER_BYTES)
    if (type === PARSE) {
      const [name, rest] = cString(body)
      const renamed = this.#name(name)
      if (renamed) this.statements.add(renamed)
      return typed(type, [encodeC(renamed), rest])
    }
    if (type === BIND) {
      const [portal, afterPortal] = cString(body)
      const [statement, rest] = cString(afterPortal)
      return typed(type, [
        encodeC(this.#name(portal)),
        encodeC(this.#name(statement)),
        rest,
      ])
    }
    if (type === DESCRIBE || type === CLOSE) {
      const [name, rest] = cString(body.subarray(1))
      const renamed = this.#name(name)
      if (type === CLOSE && body[0] === STATEMENT)
        this.statements.delete(renamed)
      return typed(type, [body.subarray(0, 1), encodeC(renamed), rest])
    }
    if (type === EXECUTE) {
      const [portal, rest] = cString(body)
      return typed(type, [encodeC(this.#name(portal)), rest])
    }
    return message
  }
}

/** A NUL-ended string at the start of `bytes`, and what follows it. */
function cString(bytes: Uint8Array): [string, Uint8Array] {
  const end = bytes.indexOf(0)
  if (end < 0) throw new Error('A protocol string has no end')
  return [decoder.decode(bytes.subarray(0, end)), bytes.subarray(end + 1)]
}

function encodeC(text: string) {
  return encoder.encode(`${text}\0`)
}

function typed(type: number, parts: Uint8Array[]) {
  const body = join(parts)
  const out = new Uint8Array(HEADER_BYTES + body.length)
  out[0] = type
  new DataView(out.buffer).setInt32(1, LENGTH_BYTES + body.length)
  out.set(body, HEADER_BYTES)
  return out
}

function join(parts: Uint8Array[]) {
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

/** The SQL that drops a statement this connection left prepared. */
export function deallocate(name: string) {
  return `DEALLOCATE "${name.replaceAll('"', '""')}"`
}
