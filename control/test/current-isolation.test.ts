// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise every supported tier through the public list route and the current sandbox handle. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { Hermitbox } from '../../sdk/typescript/src/index.ts'
import { sandboxSchema } from '../src/api-schemas.ts'
import { ISOLATIONS, type Isolation } from '../src/isolation.ts'
import type { SandboxSpec } from '../src/sandboxes.ts'
import { jsonb } from '../src/sql.ts'
import { publicContext } from './public-context.ts'

test('the public isolation field and current SDK report every selected tier', async () => {
  const ctx = await publicContext()
  try {
    for (const isolation of ISOLATIONS) {
      const spec = {
        image: '',
        isolation,
        resources: { memoryMb: 128 },
        storage: { mountPath: '/data', sizeGb: 1 },
      } satisfies SandboxSpec
      await ctx.db.execute(sql`INSERT INTO sandboxes (id, project, spec, region, state)
        VALUES (${isolation}, 'default', ${jsonb(spec)}, 'default', 'stopped')`)
    }
    const client = new Hermitbox({
      url: 'http://control.test',
      key: ctx.credential.key,
      fetch: ((input, init) =>
        ctx.app.fetch(new Request(input, init))) as typeof fetch,
    })
    const boxes = await client.sandboxes()
    const expected = Object.fromEntries(ISOLATIONS.map((tier) => [tier, tier]))
    expect(
      Object.fromEntries(boxes.map((box) => [box.id, box.toJSON().isolation])),
    ).toEqual(expected)
    expect(
      Object.fromEntries(boxes.map((box) => [box.id, box.isolation])),
    ).toEqual(expected)
    for (const box of boxes) {
      const tier: Isolation = box.isolation
      const { isolation, ...rest } = box.toJSON()
      expect(isolation).toBe(tier)
      expect(sandboxSchema.safeParse(rest).success).toBe(false)
    }
  } finally {
    await ctx.close()
  }
})
