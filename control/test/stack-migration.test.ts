// SPDX-License-Identifier: AGPL-3.0-only
/** A control DB that already recorded the surface migration can read its saved version after upgrading. */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { migrationsFolder } from '../src/database.ts'
import { one } from '../src/sql.ts'
import { freshDatabase } from './nodes.ts'

test('upgrading a populated control preserves the template version and adds preview metadata', async () => {
  const prior = await mkdtemp(join(tmpdir(), 'hermitbox-stack-migration-'))
  let database: Awaited<ReturnType<typeof freshDatabase>> | undefined
  try {
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    )
    const index = journal.entries.findIndex(
      (entry: { tag: string }) => entry.tag === '0017_gateway_activity',
    )
    expect(index).toBeGreaterThanOrEqual(0)
    journal.entries = journal.entries.slice(0, index + 1)
    await mkdir(join(prior, 'meta'))
    await writeFile(join(prior, 'meta/_journal.json'), JSON.stringify(journal))
    for (const { tag } of journal.entries)
      await copyFile(
        join(migrationsFolder, `${tag}.sql`),
        join(prior, `${tag}.sql`),
      )
    database = await freshDatabase(undefined, prior)
    const { db } = database
    // Existing installations applied 0012 with no preview column.
    await db.execute(
      sql`ALTER TABLE template_versions DROP COLUMN IF EXISTS preview`,
    )
    const box = randomUUID()
    const snapshot = randomUUID()
    await db.execute(
      sql`INSERT INTO sandboxes(id,project,spec,region) VALUES(${box},'default','{}','local')`,
    )
    await db.execute(
      sql`INSERT INTO sandbox_snapshots(id,sandbox,handle,spec) VALUES(${snapshot},${box},'saved','{}')`,
    )
    await db.execute(
      sql`INSERT INTO templates(id,project,name,spec) VALUES('imported','default','imported','{}')`,
    )
    await db.execute(
      sql`INSERT INTO template_versions(template,version,snapshot,start,plan) VALUES('imported',1,${snapshot},'launch','{}')`,
    )

    await migrate(db, { migrationsFolder })
    await migrate(db, { migrationsFolder })
    expect(
      await one<{
        snapshot: string
        start: string
        preview: unknown
        stack: unknown
      }>(
        db,
        sql`SELECT v.snapshot,v.start,v.preview,t.stack FROM template_versions v
      JOIN templates t ON t.id=v.template WHERE t.id='imported' AND v.version=1`,
      ),
    ).toEqual({
      snapshot,
      start: 'launch',
      preview: null,
      stack: null,
    })
  } finally {
    await database?.drop()
    await rm(prior, { recursive: true, force: true })
  }
})
