// SPDX-License-Identifier: AGPL-3.0-only
/** Run the installed supervisor's database startup twice in a private state directory. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import pg from 'pg'
import { credentials, embedded } from '../../../deploy/image-state.ts'
import { SECOND_MS } from '../../src/durations.ts'
import { ensureEmbeddedDatabase } from '../../src/embedded-postgres.ts'

const root = process.argv[2]
if (!root) throw new Error('Missing fixture directory')
const values = await credentials(root)
for (let attempt = 0; attempt < 2; attempt++) {
  const children: Bun.Subprocess[] = []
  try {
    await embedded(root, values, children, {
      local: true,
      runtime: root,
      storePort: 0,
    })
    const host = join(root, 'postgres')
    const connection = {
      host,
      port: 5432,
      user: 'hermitbox',
      password: values.password,
    }
    if (attempt === 0) {
      const admin = new pg.Client({ ...connection, database: 'postgres' })
      await admin.connect()
      try {
        await admin.query('DROP DATABASE hermitbox')
        await admin.query('BEGIN')
        // Hold creation after the existence checks. All four sessions must have reached a lock
        // before the catalog opens so serialized test scheduling cannot mask a startup race.
        await admin.query('LOCK TABLE pg_database IN SHARE MODE')
        const creates = Promise.allSettled(
          Array.from({ length: 4 }, () =>
            ensureEmbeddedDatabase(host, values.password),
          ),
        )
        try {
          const deadline = performance.now() + 5 * SECOND_MS
          for (;;) {
            const waiting = await admin.query(
              'SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted',
            )
            if (waiting.rows[0].n >= 4) break
            assert.ok(
              performance.now() < deadline,
              'concurrent starters did not contend',
            )
            await pause(10)
          }
        } finally {
          await admin.query('ROLLBACK')
        }
        for (const result of await creates)
          if (result.status === 'rejected') throw result.reason
        await assert.rejects(
          ensureEmbeddedDatabase(host, 'wrong-fixture-password'),
          { code: '28P01' },
        )
      } finally {
        await admin.end()
      }
    }
    const existing = new pg.Client({ ...connection, database: 'hermitbox' })
    await existing.connect()
    try {
      if (attempt === 0)
        await existing.query('CREATE TABLE retained (value integer)')
      else await existing.query('SELECT value FROM retained')
    } finally {
      await existing.end()
    }
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await Promise.all(children.map((child) => child.exited))
  }
}
