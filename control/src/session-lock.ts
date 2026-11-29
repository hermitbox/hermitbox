// SPDX-License-Identifier: AGPL-3.0-only
/** Wait for a PostgreSQL advisory lock without occupying a pool connection between attempts. */
import { setTimeout as pause } from 'node:timers/promises'
import type pg from 'pg'
import { SECOND_MS } from './durations.ts'

export async function withSessionLock<T>(
  pool: pg.Pool,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  for (;;) {
    const client = await pool.connect()
    let held = false
    try {
      const answer = await client.query<{ held: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held',
        [key],
      )
      held = answer.rows[0]?.held === true
      if (held) return await work()
    } finally {
      try {
        if (held)
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [key],
          )
      } finally {
        client.release()
      }
    }
    await pause(SECOND_MS / 20)
  }
}
