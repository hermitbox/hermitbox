// SPDX-License-Identifier: AGPL-3.0-only
/** Create the embedded control database once across restarts and concurrent startup attempts. */
import pg from 'pg'
import { SECOND_MS } from './durations.ts'

export async function ensureEmbeddedDatabase(host: string, password: string) {
  const client = new pg.Client({
    host,
    port: 5432,
    user: 'hermitbox',
    password,
    database: 'postgres',
    connectionTimeoutMillis: 10 * SECOND_MS,
    lock_timeout: 30 * SECOND_MS,
  })
  await client.connect()
  try {
    // CREATE DATABASE must run outside a transaction. Keep the check and creation under one
    // session lock in the maintenance database; closing the connection releases it on error too.
    await client.query(
      "SELECT pg_advisory_lock(hashtextextended('hermitbox:embedded-database', 0))",
    )
    const exists = await client.query(
      "SELECT FROM pg_database WHERE datname = 'hermitbox'",
    )
    if (!exists.rowCount) await client.query('CREATE DATABASE hermitbox')
  } finally {
    await client.end()
  }
}
