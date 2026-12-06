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
  FRONTEND,
  messages,
  PROTOCOL,
  protocolsFor,
  tokenOf,
} from '../src/wire.ts'

let pg: PGlite
let server: ReturnType<typeof Bun.serve>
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
        data: undefined,
        headers: { 'Sec-WebSocket-Protocol': PROTOCOL },
      })
        ? undefined
        : new Response('no', { status: 400 })
    },
    websocket: {
      async message(ws, data) {
        ws.send(await answer(pg, new Uint8Array(data as Buffer)))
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

test('a bridge with a wrong token never reaches the database', async () => {
  const wrong = await listen(`ws://127.0.0.1:${server.port}/`, 'abc.nope', 0)
  const client = new Client({
    host: '127.0.0.1',
    port: wrong.port,
    user: 'postgres',
    database: 'postgres',
  })
  client.on('error', () => undefined)
  await client.connect().catch(() => undefined)
  await expect(client.query('SELECT 1')).rejects.toThrow()
  wrong.close()
})
