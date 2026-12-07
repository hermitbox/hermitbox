// SPDX-License-Identifier: Apache-2.0
/**
 * Postgres's wire protocol over a WebSocket, between the bridge in a sandbox
 * (`bridge.ts`) and a database's Durable Object.
 *
 * Each WebSocket message is one or more whole frontend messages, as a client
 * sent them after startup; the answer is the backend's bytes for all of them.
 * The bridge holds a client's messages until one that the client waits on
 * (`SENDS_AT`), so an extended query (Parse, Bind, Execute, Sync) costs one
 * round trip, not four, and a COPY's rows go with their CopyDone.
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
  parse: 'P'.charCodeAt(0),
  copyDone: 'c'.charCodeAt(0),
  copyFail: 'f'.charCodeAt(0),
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
  // COPY FROM STDIN ends with one of these, and the client then waits.
  FRONTEND.copyDone,
  FRONTEND.copyFail,
])

/**
 * PGlite 0.3.15 cannot take a COPY's rows from a client: `COPY … FROM STDIN`
 * hangs its exec and ends its process on the wire. Such a statement never
 * reaches it; Postgres refuses it instead. COPY … TO STDOUT works.
 */
export const COPY_IN_REFUSED =
  'COPY FROM STDIN is not supported here: PGlite cannot take rows from a client. Use INSERT, or COPY TO STDOUT to read.'

type Word = { word: string; depth: number }

/**
 * The words of each statement in `sql`, upper-cased, with comments, string
 * literals (plain, E'' and dollar-quoted) and quoted identifiers left out,
 * and each word's parenthesis depth. Enough to find a COPY's direction; not a
 * parser.
 */
export function statementWords(sql: string): Word[][] {
  const statements: Word[][] = [[]]
  let depth = 0
  let i = 0
  const skipQuoted = (quote: string, backslash: boolean) => {
    for (i++; i < sql.length; i++) {
      if (backslash && sql[i] === '\\') i++
      else if (sql[i] === quote) {
        if (sql[i + 1] === quote) i++
        else break
      }
    }
    i++
  }
  while (i < sql.length) {
    const c = sql[i]
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
    } else if (c === '/' && sql[i + 1] === '*') {
      let nested = 0
      for (; i < sql.length; i++) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          nested++
          i++
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          nested--
          i++
          if (nested === 0) break
        }
      }
      i++
    } else if (c === "'") skipQuoted("'", false)
    else if (c === '"') skipQuoted('"', false)
    else if (c === '$' && /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.test(sql.slice(i))) {
      const tag = (
        sql.slice(i).match(/^\$[A-Za-z_]?[A-Za-z0-9_]*\$/) as RegExpMatchArray
      )[0]
      const end = sql.indexOf(tag, i + tag.length)
      i = end < 0 ? sql.length : end + tag.length
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++
      const word = sql.slice(i, j).toUpperCase()
      if (
        (word === 'E' || word === 'X' || word === 'B' || word === 'U&') &&
        sql[j] === "'"
      ) {
        i = j
        skipQuoted("'", word === 'E')
      } else {
        statements[statements.length - 1].push({ word, depth })
        i = j
      }
    } else {
      if (c === '(') depth++
      else if (c === ')') depth = Math.max(0, depth - 1)
      else if (c === ';') {
        statements.push([])
        depth = 0
      }
      i++
    }
  }
  return statements.filter((words) => words.length > 0)
}

/** Whether `sql` holds a COPY that reads its rows from the client. */
export function isCopyIn(sql: string): boolean {
  return statementWords(sql).some((words) => {
    if (words[0]?.word !== 'COPY') return false
    const top = words.filter((w) => w.depth === 0).map((w) => w.word)
    const from = top.indexOf('FROM')
    return from >= 0 && top[from + 1] === 'STDIN'
  })
}

/** A statement that makes Postgres raise the refusal itself, with the right transaction state. */
const REFUSAL = `DO $refused$ BEGIN RAISE EXCEPTION USING ERRCODE = 'feature_not_supported', MESSAGE = '${COPY_IN_REFUSED}'; END $refused$`

function message(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + body.length)
  out[0] = type
  new DataView(out.buffer).setInt32(1, 4 + body.length)
  out.set(body, HEADER_BYTES)
  return out
}

/** Parse is a statement name and a query, each NUL-ended, then parameter types. */
function parseParts(body: Uint8Array) {
  const nameEnd = body.indexOf(0)
  const queryEnd = body.indexOf(0, nameEnd + 1)
  return {
    name: body.subarray(0, nameEnd + 1),
    query: new TextDecoder().decode(body.subarray(nameEnd + 1, queryEnd)),
  }
}

/** The message as the database should run it: a COPY FROM STDIN becomes the refusal. */
export function guard(original: Uint8Array): Uint8Array {
  const body = original.subarray(HEADER_BYTES)
  const encode = (text: string) => new TextEncoder().encode(`${text}\0`)
  if (original[0] === FRONTEND.query) {
    const sql = new TextDecoder().decode(body.subarray(0, body.indexOf(0)))
    return isCopyIn(sql) ? message(FRONTEND.query, encode(REFUSAL)) : original
  }
  if (original[0] === FRONTEND.parse) {
    const { name, query } = parseParts(body)
    if (!isCopyIn(query)) return original
    // No parameter types: the refusal takes none.
    const rebuilt = concat([name, encode(REFUSAL), new Uint8Array(2)])
    return message(FRONTEND.parse, rebuilt)
  }
  return original
}

/** ErrorResponse and its fields, from Postgres's protocol documentation (Error and Notice Message Fields). */
const ERROR_RESPONSE = 'E'.charCodeAt(0)
const FIELD = {
  severity: 'S'.charCodeAt(0),
  severityName: 'V'.charCodeAt(0),
  code: 'C'.charCodeAt(0),
  message: 'M'.charCodeAt(0),
} as const

/** SQLSTATE invalid_authorization_specification, from Postgres's Appendix A. */
export const INVALID_AUTHORIZATION = '28000'

/** Postgres refuses a startup packet longer than this (`MAX_STARTUP_PACKET_LENGTH`, in
 * `src/include/libpq/pqcomm.h`). */
export const MAX_STARTUP_BYTES = 10000
/** What a client may send before it has authenticated: a startup packet at its longest, and as
 * much again for an SSL request and the password exchange, each far smaller. A gateway holds a
 * message until as many bytes as it declares have come, so without a bound a client that has
 * proved nothing could fill the listener's memory. */
export const UNAUTHENTICATED_BYTES = 2 * MAX_STARTUP_BYTES

/** A FATAL ErrorResponse: the client shows it and the connection ends. */
export function fatal(code: string, text: string): Uint8Array {
  const encode = (value: string) => new TextEncoder().encode(`${value}\0`)
  const fields = concat([
    new Uint8Array([FIELD.severity]),
    encode('FATAL'),
    new Uint8Array([FIELD.severityName]),
    encode('FATAL'),
    new Uint8Array([FIELD.code]),
    encode(code),
    new Uint8Array([FIELD.message]),
    encode(text),
    new Uint8Array([0]),
  ])
  return message(ERROR_RESPONSE, fields)
}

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
export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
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

/** Message types that name a prepared statement or portal, from Postgres's protocol documentation. */
const NAMED = {
  bind: 'B'.charCodeAt(0),
  describe: 'D'.charCodeAt(0),
  close: 'C'.charCodeAt(0),
  execute: 'E'.charCodeAt(0),
  statement: 'S'.charCodeAt(0),
} as const

/**
 * One client connection's own prepared statement and portal names on a backend that every
 * connection shares. Two clients that both prepare `P0` (Bun's client, pgx and Prisma name
 * theirs so) would otherwise collide, and a client that reconnects would find its old statements
 * still there. Every non-empty name is given the connection's prefix; the unnamed statement and
 * portal are left as they are, since a client uses them within one Sync. `names` holds the
 * statements prepared and not closed, which the connection's end deallocates (`deallocate`).
 */
export class Statements {
  readonly names: Set<string>
  constructor(
    readonly prefix: string,
    names: Iterable<string> = [],
  ) {
    this.names = new Set(names)
  }

  #name(name: string) {
    return name === '' ? '' : `${this.prefix}${name}`
  }

  /** One whole typed message, with its names made this connection's own. */
  rename(original: Uint8Array): Uint8Array {
    const type = original[0]
    const body = original.subarray(HEADER_BYTES)
    if (type === FRONTEND.parse) {
      const [name, rest] = cString(body)
      const renamed = this.#name(name)
      if (renamed) this.names.add(renamed)
      return message(type, concat([encodeC(renamed), rest]))
    }
    if (type === NAMED.bind) {
      const [portal, afterPortal] = cString(body)
      const [statement, rest] = cString(afterPortal)
      return message(
        type,
        concat([
          encodeC(this.#name(portal)),
          encodeC(this.#name(statement)),
          rest,
        ]),
      )
    }
    if (type === NAMED.describe || type === NAMED.close) {
      const [name, rest] = cString(body.subarray(1))
      const renamed = this.#name(name)
      if (type === NAMED.close && body[0] === NAMED.statement)
        this.names.delete(renamed)
      return message(
        type,
        concat([body.subarray(0, 1), encodeC(renamed), rest]),
      )
    }
    if (type === NAMED.execute) {
      const [portal, rest] = cString(body)
      return message(type, concat([encodeC(this.#name(portal)), rest]))
    }
    return original
  }
}

/** A NUL-ended string at the start of `bytes`, and what follows it. */
function cString(bytes: Uint8Array): [string, Uint8Array] {
  const end = bytes.indexOf(0)
  if (end < 0) throw new Error('A protocol string has no end')
  return [
    new TextDecoder().decode(bytes.subarray(0, end)),
    bytes.subarray(end + 1),
  ]
}

function encodeC(text: string) {
  return new TextEncoder().encode(`${text}\0`)
}

/** The SQL that drops a statement a connection left prepared. */
export function deallocate(name: string) {
  return `DEALLOCATE "${name.replaceAll('"', '""')}"`
}

/** What a database needs to answer a frame: PGlite's raw protocol call. */
export type Backend = {
  execProtocolRaw(message: Uint8Array): Promise<Uint8Array>
}

/**
 * The backend's answer to one frame, under the connection's own statement
 * names when `statements` is given. Terminate closes the client's
 * connection only: the database and its one backend stay up.
 */
export async function answer(
  backend: Backend,
  frame: Uint8Array,
  statements?: Statements,
): Promise<Uint8Array> {
  const out: Uint8Array[] = []
  for (const message of messages(frame)) {
    if (message[0] === FRONTEND.terminate) continue
    const guarded = guard(message)
    const sent = statements ? statements.rename(guarded) : guarded
    // A copy: PGlite answers with a view of its own buffer, which the next
    // call writes over.
    out.push((await backend.execProtocolRaw(sent)).slice())
  }
  return concat(out)
}
