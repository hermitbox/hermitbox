// SPDX-License-Identifier: Apache-2.0
/**
 * The bridge: run it in a sandbox (or anywhere with Bun or Node 22) and any
 * Postgres client there reaches a demo database at the `postgres://` URL it
 * prints, which holds a password made for that run.
 *
 *   HERMITBOX_PG_TOKEN='…' bun bridge.ts 'wss://…/api/wire' [port]
 *
 * The console's `\conninfo` prints both. The token goes to the database in
 * Sec-WebSocket-Protocol, never in the address (`src/wire.ts`), and comes
 * from the environment so it stays out of `ps`. The bridge listens on
 * 127.0.0.1 only and answers startup and authentication itself (pg-gateway):
 * with a password, SCRAM-SHA-256, so a client must know it even if the port is
 * exposed or another account on the machine reaches 127.0.0.1; without one,
 * trust, for a caller that guards the port itself. Every message after that
 * goes to the database over one WebSocket per client connection, held until
 * one the client waits on (`src/wire.ts`). No TLS: the WebSocket is TLS.
 *
 * It is a development bridge: one database backend serves every client, so
 * `SET`, temporary tables and open transactions are shared between them.
 */
import { createServer, type Socket } from 'node:net'
import {
  createScramSha256Data,
  type PostgresConnection,
  type ScramSha256Data,
} from 'pg-gateway'
import { fromNodeSocket } from 'pg-gateway/node'
import {
  concat,
  FRONTEND,
  fatal,
  INVALID_AUTHORIZATION,
  protocolsFor,
  SENDS_AT,
  UNAUTHENTICATED_BYTES,
} from './src/wire.ts'

/** The Postgres version a client is told; the database itself is PGlite 0.3.15's. */
const SERVER_VERSION = '17.5'
const DEFAULT_PORT = 5432
/** What a client is told when the database refuses the bridge's WebSocket. */
const REFUSED =
  'the database refused this token (wrong, or its database has ended); run \\conninfo again'

/** One client's WebSocket: frames out, answers back, in order. */
function channel(url: string, token: string) {
  const ws = new WebSocket(url, protocolsFor(token))
  ws.binaryType = 'arraybuffer'
  const waiting: ((bytes: Uint8Array) => void)[] = []
  let failure: Error | undefined
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => {
      failure = new Error('the database refused the WebSocket')
      reject(failure)
    })
  })
  ws.addEventListener('message', (event) => {
    waiting.shift()?.(new Uint8Array(event.data as ArrayBuffer))
  })
  return {
    opened,
    async send(frame: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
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

/** Serves one client connection until it or the database closes. The database's WebSocket opens
 * only once the client is authenticated, so a client without the password never reaches it. */
export async function serve(
  socket: Socket,
  url: string,
  token: string,
  scram?: ScramSha256Data,
) {
  let database: ReturnType<typeof channel> | undefined
  let held: Uint8Array[] = []
  let refused = false
  let connection: PostgresConnection | undefined
  socket.on('close', () => database?.close())
  const connecting = fromNodeSocket(socket, {
    serverVersion: SERVER_VERSION,
    auth: scram
      ? { method: 'scram-sha-256', getScramSha256Data: () => scram }
      : { method: 'trust' },
    // Before telling the client it is in, the bridge waits for the
    // database's WebSocket. If the database refuses it, the client gets a
    // FATAL ErrorResponse it can show, and this connection alone ends.
    async onAuthenticated() {
      const opening = channel(url, token)
      database = opening
      // A refusal is answered below; this only keeps it from being an
      // unhandled rejection that could end the bridge.
      opening.opened.catch(() => {
        refused = true
      })
      opening.closed.then(() => {
        if (!refused) socket.destroy()
      })
      const open = await opening.opened.then(
        () => true,
        () => false,
      )
      if (open) return
      console.error(`bridge: ${REFUSED}`)
      if (!connection) {
        socket.destroy()
        return
      }
      await connection.detach()
      socket.end(fatal(INVALID_AUTHORIZATION, REFUSED))
    },
    async onMessage(data, { isAuthenticated }) {
      // Startup and authentication are pg-gateway's to answer.
      if (!isAuthenticated || !database) return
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
  // A client that has proved nothing gets no more of the bridge's memory than this: the
  // gateway holds a message until as many bytes as it declares have come.
  let unauthenticated = 0
  const bounded = (chunk: Buffer) => {
    if (connection?.isAuthenticated) {
      socket.off('data', bounded)
      return
    }
    unauthenticated += chunk.length
    if (unauthenticated > UNAUTHENTICATED_BYTES) socket.destroy()
  }
  socket.on('data', bounded)
  connection = await connecting
}

/** Listens on 127.0.0.1:`port` (0 for any) and says where. */
export async function listen(
  url: string,
  token: string,
  port = DEFAULT_PORT,
  password?: string,
) {
  // Derived once: every client proves the same password.
  const scram = password ? await createScramSha256Data(password) : undefined
  const server = createServer((socket) => {
    serve(socket, url, token, scram).catch((error) => {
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
  // Made for this run: another account on this machine reaches 127.0.0.1 too.
  const password = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString('base64url')
  const { port: bound } = await listen(
    url,
    token,
    port ? Number(port) : undefined,
    password,
  )
  console.log(
    `bridge: postgres://postgres:${password}@localhost:${bound}/postgres reaches the database`,
  )
}
