// SPDX-License-Identifier: Apache-2.0
/**
 * The bridge: run it in a sandbox (or anywhere with Bun or Node 22) and any
 * Postgres client there reaches a demo database as
 * `postgres://postgres@localhost:5432/postgres`.
 *
 *   HERMITBOX_PG_TOKEN='…' bun bridge.ts 'wss://…/api/wire' [port]
 *
 * The console's `\conninfo` prints both. The token goes to the database in
 * Sec-WebSocket-Protocol, never in the address (`src/wire.ts`), and comes
 * from the environment so it stays out of `ps`. The bridge listens on
 * 127.0.0.1 only and answers startup and authentication itself (pg-gateway,
 * trust: nothing outside the sandbox can reach it). Every message after that
 * goes to the database over one WebSocket per client connection, held until
 * one the client waits on (`src/wire.ts`). No TLS: the WebSocket is TLS.
 *
 * It is a development bridge: one database backend serves every client, so
 * `SET`, temporary tables and open transactions are shared between them.
 */
import { createServer, type Socket } from 'node:net'
import { fromNodeSocket } from 'pg-gateway/node'
import { concat, FRONTEND, protocolsFor, SENDS_AT } from './src/wire.ts'

/** The Postgres version a client is told; the database itself is PGlite 0.3.15's. */
const SERVER_VERSION = '17.5'
const DEFAULT_PORT = 5432

/** One client's WebSocket: frames out, answers back, in order. */
function channel(url: string, token: string) {
  const ws = new WebSocket(url, protocolsFor(token))
  ws.binaryType = 'arraybuffer'
  const waiting: ((bytes: Uint8Array) => void)[] = []
  let failure: Error | undefined
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => {
      failure = new Error('the database WebSocket failed')
      reject(failure)
    })
  })
  ws.addEventListener('message', (event) => {
    waiting.shift()?.(new Uint8Array(event.data as ArrayBuffer))
  })
  return {
    opened,
    async send(frame: Uint8Array): Promise<Uint8Array> {
      await opened
      if (failure) throw failure
      return new Promise((resolve) => {
        waiting.push(resolve)
        ws.send(frame)
      })
    },
    close() {
      ws.close()
    },
    closed: new Promise<void>((resolve) =>
      ws.addEventListener('close', () => resolve()),
    ),
  }
}

/** Serves one client connection until it or the database closes. */
export async function serve(socket: Socket, url: string, token: string) {
  const database = channel(url, token)
  let held: Uint8Array[] = []
  // A database that refuses the WebSocket (a wrong token, an ended database)
  // ends this client's connection only, never the bridge.
  database.opened.catch((error: Error) => {
    console.error(`bridge: ${error.message}`)
    socket.destroy()
  })
  database.closed.then(() => socket.destroy())
  socket.on('close', () => database.close())
  await fromNodeSocket(socket, {
    serverVersion: SERVER_VERSION,
    auth: { method: 'trust' },
    async onMessage(data, { isAuthenticated }) {
      // Startup and authentication are pg-gateway's to answer.
      if (!isAuthenticated) return
      // Terminate ends this client's connection, not the database: nothing
      // to send, and the client closes its socket next.
      if (data[0] === FRONTEND.terminate) {
        database.close()
        return new Uint8Array()
      }
      held.push(data.slice())
      if (!SENDS_AT.has(data[0])) return new Uint8Array()
      const frame = concat(held)
      held = []
      return database.send(frame)
    },
  })
}

/** Listens on 127.0.0.1:`port` (0 for any) and says where. */
export function listen(url: string, token: string, port = DEFAULT_PORT) {
  const server = createServer((socket) => {
    serve(socket, url, token).catch((error) => {
      console.error(`bridge: ${error.message}`)
      socket.destroy()
    })
  })
  return new Promise<{ port: number; close(): void }>((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        close: () => server.close(),
      })
    })
  })
}

if (import.meta.main) {
  const [url, port] = process.argv.slice(2)
  const token = process.env.HERMITBOX_PG_TOKEN
  if (!token || (!url?.startsWith('wss://') && !url?.startsWith('ws://'))) {
    console.error(
      "usage: HERMITBOX_PG_TOKEN='…' bun bridge.ts 'wss://…/api/wire' [port]",
    )
    process.exit(2)
  }
  const { port: bound } = await listen(
    url,
    token,
    port ? Number(port) : undefined,
  )
  console.log(
    `bridge: postgres://postgres@localhost:${bound}/postgres reaches the database`,
  )
}
