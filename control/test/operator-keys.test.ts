// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Project keys as an operator makes, lists and revokes them through the operator API, and what
 * each key can then do on the public API, against real Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { StatusCodes } from 'http-status-codes'
import { THRESHOLDS } from '../src/health.ts'
import { withKeys } from '../src/keys.ts'
import { createOperatorApi, OPERATOR_BASE } from '../src/operator-api.ts'
import { ensureProject } from '../src/project-admission.ts'
import type { FleetRuntime } from '../src/runtime-engine.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

describe.skipIf(!hasDatabase)('project keys', () => {
  let ctx: Awaited<ReturnType<typeof publicContext>>
  let operator: Hono
  const operatorToken = 'operator-token-for-key-tests'
  const call = (
    method: string,
    path: string,
    body?: unknown,
    token = operatorToken,
  ) =>
    operator.request(`http://internal${OPERATOR_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
  const list = (key: string) =>
    ctx.app.request('http://control.test/v1/sandboxes', {
      headers: { authorization: `Bearer ${key}` },
    })

  beforeAll(async () => {
    ctx = await publicContext()
    operator = createOperatorApi({
      db: ctx.db,
      runtime: ctx.boxes.engine as FleetRuntime,
      thresholds: THRESHOLDS,
      token: operatorToken,
      relocate: async () => {},
    })
    withKeys(operator, ctx.db, 'default')
  })
  afterAll(async () => {
    await ctx?.close()
  })

  test('a key an operator makes works on the public API until it is revoked', async () => {
    const made = await call('POST', '/keys', { name: 'ci' })
    expect(made.status).toBe(StatusCodes.CREATED)
    const key = (await made.json()) as {
      id: string
      name: string
      project: string
      key: string
    }
    expect(key).toMatchObject({ name: 'ci', project: 'default' })
    expect((await list(key.key)).status).toBe(StatusCodes.OK)

    const listed = (await (await call('GET', '/keys')).json()) as {
      keys: Array<Record<string, unknown>>
    }
    const row = listed.keys.find((k) => k.id === key.id)
    expect(Object.keys(row ?? {}).sort()).toEqual([
      'createdAt',
      'id',
      'name',
      'project',
      'revokedAt',
    ])
    expect(row?.revokedAt).toBeNull()
    expect(JSON.stringify(listed)).not.toContain(key.key)

    expect(await (await call('DELETE', `/keys/${key.id}`)).json()).toEqual({
      existed: true,
    })
    expect((await list(key.key)).status).toBe(StatusCodes.UNAUTHORIZED)
    const after = (await (await call('GET', '/keys')).json()) as {
      keys: Array<{ id: string; revokedAt: string | null }>
    }
    const revokedAt = after.keys.find((k) => k.id === key.id)?.revokedAt
    expect(revokedAt).toBeTruthy()
    // Revoking again keeps the first time and still answers that the key existed.
    expect(await (await call('DELETE', `/keys/${key.id}`)).json()).toEqual({
      existed: true,
    })
    const again = (await (await call('GET', '/keys')).json()) as typeof after
    expect(again.keys.find((k) => k.id === key.id)?.revokedAt).toBe(revokedAt)
    expect((await list(ctx.credential.key)).status).toBe(StatusCodes.OK)
  })

  test("a key belongs to one project: it sees only that project's sandboxes and another project can't revoke it", async () => {
    const other = (await (
      await call('POST', '/keys', { name: 'other', project: 'default' })
    ).json()) as { id: string; key: string }
    const created = await ctx.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id } = (await created.json()) as { id: string }
    await ensureProject(ctx.db, 'elsewhere')
    const foreign = (await (
      await call('POST', '/keys', { name: 'foreign', project: 'elsewhere' })
    ).json()) as { id: string; key: string; project: string }
    expect(foreign.project).toBe('elsewhere')
    const seen = (await (await list(foreign.key)).json()) as {
      sandboxes: Array<{ id: string }>
    }
    expect(seen.sandboxes.map((s) => s.id)).not.toContain(id)
    expect(
      (
        await ctx.app.request(`http://control.test/v1/sandboxes/${id}`, {
          headers: { authorization: `Bearer ${foreign.key}` },
        })
      ).status,
    ).toBe(StatusCodes.NOT_FOUND)
    // A revoke names the project it is for; the same id under another project is not this key.
    expect(
      await (
        await call('DELETE', `/keys/${other.id}?project=elsewhere`)
      ).json(),
    ).toEqual({ existed: false })
    expect((await list(other.key)).status).toBe(StatusCodes.OK)
    const elsewhere = (await (
      await call('GET', '/keys?project=elsewhere')
    ).json()) as { keys: Array<{ id: string }> }
    expect(elsewhere.keys.map((k) => k.id)).toEqual([foreign.id])
    expect(
      await (
        await call('DELETE', '/keys/00000000-0000-4000-8000-000000000000')
      ).json(),
    ).toEqual({ existed: false })
    await ctx.boxes.delete(id)
  })

  test('a key needs a name of 1 to 128 characters, a project that exists and the operator token', async () => {
    for (const body of [
      {},
      { name: '' },
      { name: '   ' },
      { name: 'n'.repeat(129) },
      { name: 7 },
      'not json',
    ]) {
      const refused = await call('POST', '/keys', body)
      expect(refused.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    }
    expect(
      (await call('POST', '/keys', { name: 'x', project: 7 })).status,
    ).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(
      (await call('POST', '/keys', { name: 'x', project: 'no-such-project' }))
        .status,
    ).toBe(StatusCodes.NOT_FOUND)
    expect(
      (await call('POST', '/keys', { name: 'x' }, ctx.credential.key)).status,
    ).toBe(StatusCodes.UNAUTHORIZED)
    expect((await call('GET', '/keys', undefined, 'wrong')).status).toBe(
      StatusCodes.UNAUTHORIZED,
    )
    expect(
      (await call('POST', '/keys', { name: 'n'.repeat(128) })).status,
    ).toBe(StatusCodes.CREATED)
  })
})
