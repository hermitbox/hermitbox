// SPDX-License-Identifier: AGPL-3.0-only
/** Held snapshots and their source data must outlive forks from either kind of template. */
import { sql } from 'drizzle-orm'
import type { Db } from './database.ts'
import { one } from './sql.ts'

export function templateRetains(
  db: Db,
  item: { snapshot: string } | { sandbox: string },
) {
  if ('snapshot' in item)
    return one(
      db,
      sql`SELECT 1 FROM template_versions WHERE snapshot=${item.snapshot}
      UNION ALL SELECT 1 FROM template_copies WHERE snapshot=${item.snapshot} LIMIT 1`,
    )
  return one(
    db,
    sql`SELECT 1 FROM template_versions v JOIN sandbox_snapshots s ON s.id=v.snapshot WHERE s.sandbox=${item.sandbox}
    UNION ALL SELECT 1 FROM template_copies WHERE sandbox=${item.sandbox} AND snapshot IS NOT NULL LIMIT 1`,
  )
}
