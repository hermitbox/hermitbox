// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Postgres handles and migration location; queries belong to the module owning each table. */
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { Logger } from 'drizzle-orm/logger'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { MINUTE_MS, SECOND_MS } from './durations.ts'
import * as schema from './schema/fleet.ts'

export type Db = NodePgDatabase<typeof schema>
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
export type Queryable = Db | Tx
export const migrationsFolder = process.env.HERMITBOX_ASSET_DIR
  ? join(process.env.HERMITBOX_ASSET_DIR, 'migrations')
  : fileURLToPath(new URL('./schema/migrations', import.meta.url))
// PostgreSQL SQLSTATE, lock_not_available: https://www.postgresql.org/docs/current/errcodes-appendix.html
export const LOCK_NOT_AVAILABLE = '55P03'
// PostgreSQL SQLSTATE unique_violation, from the same error-code registry.
export const UNIQUE_VIOLATION = '23505'
// PostgreSQL SQLSTATE classes 08 (connection exception) and 57 (operator intervention, which holds
// 57P03 cannot_connect_now while the server starts), from the same error-code registry.
const NOT_YET_SERVING = ['08', '57']
/** How long control waits for a Postgres that isn't serving yet, such as a first start's initdb. */
export const DATABASE_WAIT_MS = 5 * MINUTE_MS
export const createPool = (connectionString: string, max = 10) => {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 70 * SECOND_MS,
  })
  pool.on('error', (error) =>
    console.error('postgres: resting connection closed', error.message),
  )
  return pool
}
export const createDb = (pool: pg.Pool, logger?: Logger): Db =>
  drizzle(pool, { schema, logger })
/**
 * Resolves once Postgres answers a query. A server that isn't serving yet (refused, cut off while
 * its first start initialises, or starting) is asked again each second until `waitMs` runs out;
 * any other answer from Postgres, such as a refused password, throws at once.
 */
export async function waitForDatabase(
  pool: pg.Pool,
  waitMs = DATABASE_WAIT_MS,
  retryMs = SECOND_MS,
) {
  const deadline = Date.now() + waitMs
  let told = false
  for (;;) {
    try {
      await pool.query('SELECT 1')
      return
    } catch (error) {
      const answered =
        error instanceof pg.DatabaseError &&
        !NOT_YET_SERVING.includes(String(error.code).slice(0, 2))
      if (answered || Date.now() + retryMs > deadline) throw error
      if (!told)
        console.error('postgres: not serving yet; waiting for it to start')
      told = true
      await pause(retryMs)
    }
  }
}
