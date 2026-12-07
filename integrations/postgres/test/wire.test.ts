// SPDX-License-Identifier: Apache-2.0
/**
 * The bridge end to end: node-postgres connects to the bridge on localhost,
 * which carries the wire protocol over a WebSocket to a server that answers
 * the way a database's Durable Object does (`answer` on a real PGlite).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { Client } from 'pg'
import { listen } from '../bridge.ts'
import {
  answer,
  concat,
  deallocate,
  FRONTEND,
  guard,
  INVALID_AUTHORIZATION,
  isCopyIn,
  messages,
  PROTOCOL,
  protocolsFor,
  Statements,
  tokenOf,
} from '../src/wire.ts'

let pg: PGlite
let connections = 0
let open = 0
let server: ReturnType<typeof Bun.serve<Statements>>
let bridge: { port: number; close(): void }
const TOKEN = 'abc.secret'

beforeAll(async () => {
  pg = await PGlite.create()
  server = Bun.serve({
    port: 0,
    fetch(request, srv) {
      // As the database object does: the token from the subprotocol, or 403.
      const offered = tokenOf(request)
      if (!offered.ok || offered.token !== TOKEN)
        return new Response('wrong token', { status: 403 })
      return srv.upgrade(request, {
        // As the database object does: each connection its own statement names.
        data: new Statements(`h${++connections}_`),
        headers: { 'Sec-WebSocket-Protocol': PROTOCOL },
      })
        ? undefined
        : new Response('no', { status: 400 })
    },
    websocket: {
      async message(ws, data) {
        ws.send(await answer(pg, new Uint8Array(data as Buffer), ws.data))
      },
      async open() {
        open++
      },
      async close() {
        // As the database object does: once no connection is left, nobody is mid-query.
        if (--open === 0) await pg.exec('DEALLOCATE ALL').catch(() => undefined)
      },
    },
  })
  bridge = await listen(`ws://127.0.0.1:${server.port}/`, TOKEN, 0)
})

afterAll(async () => {
  bridge.close()
  server.stop(true)
  await pg.close()
})

const connect = async () => {
  const client = new Client({
    host: '127.0.0.1',
    port: bridge.port,
    user: 'postgres',
    database: 'postgres',
  })
  await client.connect()
  return client
}

test('a client runs simple and parameterized queries through the bridge', async () => {
  const client = await connect()
  await client.query('CREATE TABLE notes (id serial, body text)')
  await client.query('INSERT INTO notes (body) VALUES ($1), ($2)', ['a', 'b'])
  const rows = await client.query<{ body: string }>(
    'SELECT body FROM notes WHERE id > $1 ORDER BY id',
    [0],
  )
  expect(rows.rows.map((row) => row.body)).toEqual(['a', 'b'])
  await client.end()
})

test('an error answers that query only, and the connection goes on', async () => {
  const client = await connect()
  await expect(client.query('SELECT * FROM missing')).rejects.toThrow(
    'relation "missing" does not exist',
  )
  const ok = await client.query<{ n: number }>('SELECT 1::int AS n')
  expect(ok.rows[0].n).toBe(1)
  await client.end()
})

test('a second connection sees what the first committed', async () => {
  const first = await connect()
  await first.query('CREATE TABLE seen (a int); INSERT INTO seen VALUES (7)')
  await first.end()
  const second = await connect()
  const rows = await second.query<{ a: number }>('SELECT a FROM seen')
  expect(rows.rows[0].a).toBe(7)
  await second.end()
})

test('a frame splits into whole messages, and a cut one is refused', () => {
  const sync = new Uint8Array([FRONTEND.sync, 0, 0, 0, 4])
  const query = concat([
    new Uint8Array([FRONTEND.query, 0, 0, 0, 13]),
    new TextEncoder().encode('SELECT 1\0'),
  ])
  expect(messages(concat([query, sync])).map((m) => m[0])).toEqual([
    FRONTEND.query,
    FRONTEND.sync,
  ])
  expect(() => messages(query.subarray(0, 8))).toThrow()
})

test('a token travels in the subprotocol, and one in the address is refused', () => {
  const at = (url: string, protocols?: string[]) =>
    tokenOf(
      new Request(url, {
        headers: protocols
          ? { 'Sec-WebSocket-Protocol': protocols.join(', ') }
          : {},
      }),
    )
  expect(at('https://x/api/wire', protocolsFor('id.secret'))).toEqual({
    ok: true,
    token: 'id.secret',
  })
  expect(at('https://x/api/wire?token=id.secret').ok).toBe(false)
  expect(
    at('https://x/api/wire?token=id.secret', protocolsFor('id.secret')).ok,
  ).toBe(false)
  expect(at('https://x/api/wire').ok).toBe(false)
  expect(at('https://x/api/wire', ['hermitbox-token.id.secret']).ok).toBe(false)
})

test('a bridge with a password admits only a client that gives it, and serves that one', async () => {
  const password = 'per-sandbox-secret'
  const guarded = await listen(
    `ws://127.0.0.1:${server.port}/`,
    TOKEN,
    0,
    password,
  )
  const client = (given?: string) => {
    const made = new Client({
      host: '127.0.0.1',
      port: guarded.port,
      user: 'postgres',
      database: 'postgres',
      ...(given === undefined ? {} : { password: given }),
    })
    made.on('error', () => undefined)
    return made
  }
  for (const given of [undefined, 'wrong'])
    expect(
      await client(given)
        .connect()
        .then(
          () => 'connected',
          () => 'refused',
        ),
    ).toBe('refused')
  const admitted = client(password)
  await admitted.connect()
  const rows = await admitted.query<{ n: number }>('SELECT 40 + 2 AS n')
  expect(rows.rows[0]?.n).toBe(42)
  await admitted.end()
  guarded.close()
})

test('a wrong token gets a FATAL 28000 at connect, and the bridge serves the next client', async () => {
  const wrong = await listen(`ws://127.0.0.1:${server.port}/`, 'abc.nope', 0)
  const refused = new Client({
    host: '127.0.0.1',
    port: wrong.port,
    user: 'postgres',
    database: 'postgres',
  })
  refused.on('error', () => undefined)
  const failure = (await refused.connect().catch((error) => error)) as {
    code?: string
    severity?: string
    message?: string
  }
  expect(failure.code).toBe(INVALID_AUTHORIZATION)
  expect(failure.severity).toBe('FATAL')
  expect(failure.message).toContain('run \\conninfo again')
  // The same bridge, the next client: refused the same way, not dropped.
  const again = new Client({
    host: '127.0.0.1',
    port: wrong.port,
    user: 'postgres',
    database: 'postgres',
  })
  again.on('error', () => undefined)
  const second = (await again.connect().catch((error) => error)) as {
    code?: string
  }
  expect(second.code).toBe(INVALID_AUTHORIZATION)
  wrong.close()
})

test('COPY FROM STDIN is refused by Postgres itself, and the connection goes on', async () => {
  const client = await connect()
  await client.query('CREATE TABLE copied (a int)')
  const refused = await client
    .query('COPY copied FROM STDIN')
    .catch((error: { code?: string }) => error)
  expect((refused as { code?: string }).code).toBe('0A000')
  const out = await client.query<{ n: number }>('SELECT 1::int AS n')
  expect(out.rows[0].n).toBe(1)
  await client.end()
})

test('a Parse of COPY FROM STDIN keeps its statement name and loses the COPY', () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  const body = concat([encode('s1\0copy t from stdin\0'), new Uint8Array(2)])
  const parse = new Uint8Array(5 + body.length)
  parse[0] = FRONTEND.parse
  new DataView(parse.buffer).setInt32(1, 4 + body.length)
  parse.set(body, 5)
  const guarded = new TextDecoder().decode(guard(parse).subarray(5))
  expect(guarded.startsWith('s1\0DO $refused$')).toBe(true)
  expect(guarded.includes('copy t from stdin')).toBe(false)
  expect(isCopyIn(guarded)).toBe(false)
  expect(isCopyIn('COPY t (a, b) FROM\n  STDIN WITH (FORMAT csv)')).toBe(true)
  expect(isCopyIn('COPY t TO STDOUT')).toBe(false)
})

test('COPY FROM STDIN is found past comments and case, never inside strings', () => {
  const copyIn = [
    'COPY t FROM STDIN',
    'copy t from /* the client */ stdin',
    'COPY t (a, b) FROM\n  -- rows follow\n  STDIN WITH (FORMAT csv)',
    'SELECT 1; COPY t FROM STDIN',
    'COPY "My Table" FROM stdin',
  ]
  const not = [
    "SELECT 'copy from stdin'",
    'SELECT $$ COPY t FROM STDIN $$',
    "SELECT E'it\\'s copy t from stdin'",
    '-- COPY t FROM STDIN\nSELECT 1',
    'COPY t TO STDOUT',
    'COPY (SELECT * FROM stdin) TO STDOUT',
    'SELECT * FROM stdin',
  ]
  for (const sql of copyIn) expect([sql, isCopyIn(sql)]).toEqual([sql, true])
  for (const sql of not) expect([sql, isCopyIn(sql)]).toEqual([sql, false])
})

test('a database that refuses the WebSocket ends that client only, not the bridge', async () => {
  const refused = await listen('ws://127.0.0.1:1/', 'x.y', 0)
  const attempt = new Client({
    host: '127.0.0.1',
    port: refused.port,
    user: 'postgres',
    database: 'postgres',
  })
  attempt.on('error', () => undefined)
  const failure = (await attempt.connect().catch((error) => error)) as {
    code?: string
  }
  expect(failure.code).toBe(INVALID_AUTHORIZATION)
  // The same bridge process still serves other bridges' clients.
  const ok = await connect()
  expect((await ok.query<{ n: number }>('SELECT 2::int AS n')).rows[0].n).toBe(
    2,
  )
  await ok.end()
  refused.close()
})

test('two clients that prepare the same names at once, and a reconnect, do not collide', async () => {
  const read = { name: 'P0', text: 'SELECT $1::int + 1 AS n' }
  const one = await connect()
  const two = await connect()
  expect((await one.query({ ...read, values: [1] })).rows[0].n).toBe(2)
  expect((await two.query({ ...read, values: [2] })).rows[0].n).toBe(3)
  await one.end()
  const three = await connect()
  expect((await three.query({ ...read, values: [3] })).rows[0].n).toBe(4)
  // While others are connected, a closed client's statement stays under its own prefix.
  const prepared = async (client: Client) =>
    (
      await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_prepared_statements',
      )
    ).rows[0].n
  expect(await prepared(three)).toBe(3)
  await two.end()
  await three.end()
  // Once nobody is connected, they all go.
  const four = await connect()
  for (let tries = 0; tries < 50 && (await prepared(four)) !== 0; tries++)
    await Bun.sleep(20)
  expect(await prepared(four)).toBe(0)
  await four.end()
})

test('a renamed Parse keeps its query, and the unnamed statement stays unnamed', () => {
  const statements = new Statements('h9_')
  const body = concat([
    new TextEncoder().encode('P0\0SELECT 1\0'),
    new Uint8Array(2),
  ])
  const parse = new Uint8Array(5 + body.length)
  parse[0] = FRONTEND.parse
  new DataView(parse.buffer).setInt32(1, 4 + body.length)
  parse.set(body, 5)
  const renamed = statements.rename(parse)
  expect(new TextDecoder().decode(renamed.subarray(5))).toStartWith(
    'h9_P0\0SELECT 1\0',
  )
  expect(new DataView(renamed.buffer).getInt32(1)).toBe(renamed.length - 1)
  expect([...statements.names]).toEqual(['h9_P0'])
  const plain = concat([
    new TextEncoder().encode('\0SELECT 2\0'),
    new Uint8Array(2),
  ])
  const unnamed = new Uint8Array(5 + plain.length)
  unnamed[0] = FRONTEND.parse
  new DataView(unnamed.buffer).setInt32(1, 4 + plain.length)
  unnamed.set(plain, 5)
  expect(statements.rename(unnamed)).toEqual(unnamed)
  expect(statements.names.size).toBe(1)
  expect(deallocate('h9_"x')).toBe('DEALLOCATE "h9_""x"')
})
