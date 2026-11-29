// SPDX-License-Identifier: AGPL-3.0-only
/** A service variant has its own reusable snapshot and leaves the plain stack untouched. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { publicContext } from './public-context.ts'

test('the PostgreSQL stack variant sets a local connection URL and reuses its own snapshot', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    const create = async (
      services?: string[],
      entrypoint?: string[],
      template = 'nextjs',
    ) => {
      const response = await c.request('/sandboxes', 'POST', {
        template,
        services,
        entrypoint,
      })
      expect(response.status, await response.clone().text()).toBe(
        StatusCodes.CREATED,
      )
      const box = await response.json()
      return c.boxes.record(box.id, 'default')
    }
    const composed = await create(['postgres'])
    expect(composed.spec.env?.DATABASE_URL).toBe(
      'postgresql://hermitbox@127.0.0.1:5432/postgres',
    )
    expect((await create(['postgres'])).source_snapshot).toBe(
      composed.source_snapshot,
    )
    const custom = await create(['postgres'], ['node', 'custom.mjs'])
    expect(custom.spec.entrypoint).toEqual([
      'node',
      '/data/.hermitbox/services/start.cjs',
      'node',
      'custom.mjs',
    ])
    const list = await (await c.request('/templates')).json()
    const variant = list.templates.find(
      (row: { name: string }) => row.name === 'nextjs+postgres',
    )
    expect(variant?.id).toBeString()
    for (const template of [variant.name, variant.id]) {
      const fork = await create(undefined, ['node', 'custom.mjs'], template)
      expect(fork.spec.entrypoint).toEqual(custom.spec.entrypoint)
      expect(fork.source_snapshot).toBe(composed.source_snapshot)
    }
    const plain = await create()
    expect(plain.source_snapshot).not.toBe(composed.source_snapshot)
    expect(plain.spec.env?.DATABASE_URL).toBeUndefined()
    const count = await c.db.execute(
      sql`SELECT count(*)::int AS n FROM template_copies WHERE snapshot IS NOT NULL`,
    )
    expect(count.rows[0]?.n).toBe(2)
  } finally {
    await c.close()
  }
})

test('a Redis service has its own ready snapshot and wraps the selected app', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    const create = async (services: string[]) => {
      const response = await c.request('/sandboxes', 'POST', {
        template: 'nextjs',
        services,
        entrypoint: ['node', 'app.mjs'],
      })
      expect(response.status, await response.clone().text()).toBe(
        StatusCodes.CREATED,
      )
      return c.boxes.record((await response.json()).id, 'default')
    }
    const cache = await create(['redis'])
    expect(cache.spec.env?.REDIS_URL).toBe('redis://127.0.0.1:6379/0')
    expect(cache.spec.entrypoint).toEqual([
      'node',
      '/data/.hermitbox/services/start-redis.cjs',
      'node',
      'app.mjs',
    ])
    expect((await create(['redis'])).source_snapshot).toBe(
      cache.source_snapshot,
    )
    const database = await create(['postgres'])
    expect(database.source_snapshot).not.toBe(cache.source_snapshot)
    expect(database.spec.env?.REDIS_URL).toBeUndefined()
  } finally {
    await c.close()
  }
})

test('standalone databases retain their service when the project overrides its app command', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    for (const [template, entry] of [
      ['postgres', 'start.cjs'],
      ['redis', 'start-redis.cjs'],
    ]) {
      const request = { template, entrypoint: ['node', 'custom.mjs'] }
      const response = await c.request('/sandboxes', 'POST', request)
      expect(response.status, await response.clone().text()).toBe(
        StatusCodes.CREATED,
      )
      const record = await c.boxes.record((await response.json()).id, 'default')
      expect(record.spec.entrypoint).toEqual([
        'node',
        `/data/.hermitbox/services/${entry}`,
        'node',
        'custom.mjs',
      ])
      const duplicate = await c.request('/sandboxes', 'POST', {
        ...request,
        services: ['postgres'],
      })
      expect(duplicate.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    }
  } finally {
    await c.close()
  }
})
