// SPDX-License-Identifier: AGPL-3.0-only
/** Non-Node language projects attach the same fork-local services to their own start commands. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { one } from '../src/sql.ts'
import { enrollStack } from '../src/stack-templates.ts'
import { publicContext } from './public-context.ts'

for (const project of ['python', 'go']) {
  test(`${project} prepares a distinct snapshot recipe for its database or cache`, async () => {
    const c = await publicContext()
    try {
      for (const service of ['postgres', 'redis'] as const) {
        const variant = await enrollStack(c.db, 'default', project, [service])
        if (!variant?.stack?.serviceEntrypoint)
          throw new Error('Missing composed service entrypoint')
        const stored = await one<{ name: string; env: Record<string, string> }>(
          c.db,
          sql`SELECT name, spec->'env' AS env FROM templates WHERE id=${variant.id}`,
        )
        expect(stored?.name).toBe(`${project}+${service}`)
        expect(
          stored?.env[service === 'postgres' ? 'DATABASE_URL' : 'REDIS_URL'],
        ).toContain('127.0.0.1')
        expect(variant.stack.serviceEntrypoint[0]).toStartWith(
          '/data/.hermitbox/services/',
        )
      }
    } finally {
      await c.close()
    }
  })
}
