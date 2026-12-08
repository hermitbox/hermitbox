// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * One database's Postgres, in a process of its own: `hermitbox db instance`, which the supervisor
 * (`db-serve.ts`) starts and never a person. `serve` opens the database's PGlite and serves it
 * with pglite-socket on a Unix socket until the supervisor says stop, so a sleeping database holds
 * no memory at all: its process has ended. `init` makes a database's files and `seed` makes them
 * from another database's dump; both end when done. Not for client connections, which reach it
 * only through the supervisor.
 */
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { deallocate } from '../../integrations/postgres/src/wire.ts'
import { openDatabase } from './db-pglite.ts'

/** Connections one database takes at once; they share its one backend in turn. */
const MAX_CONNECTIONS = 64
/** PostgreSQL Appendix A error code `invalid_sql_statement_name` (26000): missing prepared statement on DEALLOCATE. */
const INVALID_SQL_STATEMENT_NAME = '26000'

/** What the supervisor sends a serving backend, and what it answers. */
export type BackendMessage =
  | { stop: true }
  | { deallocate: string }
  | { dump: string; id: number }
export type BackendAnswer = { ready: true } | { dumped: number }

export async function backend(args: string[]) {
  const [mode, dir, extra] = args
  if (!dir)
    throw new Error('Usage: hermitbox db instance <serve|init|seed> <dir>')
  if (mode === 'init') return (await openDatabase(dir)).close()
  if (mode === 'seed') {
    if (!extra)
      throw new Error('Usage: hermitbox db instance seed <dir> <dump>')
    return (await openDatabase(dir, Bun.file(extra))).close()
  }
  if (mode !== 'serve' || !extra || !process.send)
    throw new Error('Usage: hermitbox db instance serve <dir> <socket>')
  const send = process.send.bind(process)
  const db = await openDatabase(dir)
  const server = new PGLiteSocketServer({
    db,
    path: extra,
    maxConnections: MAX_CONNECTIONS,
  })
  await server.start()
  const stop = async () => {
    await server.stop()
    await db.close()
    process.exit(0)
  }
  // The supervisor gone: nobody can reach this database any more, so it closes cleanly.
  process.on('disconnect', () => {
    void stop().catch((error) => {
      console.error(
        'db backend stop failed:',
        error instanceof Error ? error.message : 'error',
      )
      process.exit(1)
    })
  })
  process.on('message', (message: BackendMessage) => {
    void (async () => {
      if ('stop' in message) await stop()
      else if ('deallocate' in message)
        await db
          .exec(deallocate(message.deallocate))
          .catch((error: unknown) => {
            const code = (error as { code?: unknown }).code
            if (code !== INVALID_SQL_STATEMENT_NAME)
              console.error(
                'db backend deallocate failed:',
                error instanceof Error ? error.message : 'error',
              )
          })
      else if ('dump' in message) {
        await Bun.write(message.dump, await db.dumpDataDir('none'))
        send({ dumped: message.id } satisfies BackendAnswer)
      }
    })().catch((error) => {
      console.error(
        'db backend message failed:',
        error instanceof Error ? error.message : 'error',
      )
      process.exitCode = 1
    })
  })
  send({ ready: true } satisfies BackendAnswer)
}
