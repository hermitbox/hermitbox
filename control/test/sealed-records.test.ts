// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Sandbox secrets at rest: raw rows never hold their plaintext, and a sealed value stays with its record. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { makeSchema } from '../src/api-schemas.ts'
import type { ProjectAdmission } from '../src/project-admission.ts'
import { Projects } from '../src/projects.ts'
import { runtimeSpec } from '../src/sandboxes.ts'
import {
  freshDigestKey,
  keyRing,
  newSecretKey,
  SecretSeal,
} from '../src/sealed-secrets.ts'
import { one, rows } from '../src/sql.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

const SECRET = 'sealed-plaintext-never-stored'
const spec = {
  image: 'alpine:3.22',
  resources: { memoryMb: 128 },
  ports: [{ name: 'http', port: 8080, audience: 'public' }],
  secrets: { TOKEN: SECRET },
}

describe.skipIf(!hasDatabase)('sealed sandbox secrets', () => {
  let ctx: Awaited<ReturnType<typeof publicContext>>
  beforeAll(async () => {
    ctx = await publicContext()
  })
  afterAll(async () => {
    await ctx?.close()
  })
  const stored = async () =>
    (
      await rows<{ text: string }>(
        ctx.db,
        sql`SELECT spec::text AS text FROM sandboxes UNION ALL SELECT spec::text FROM sandbox_snapshots
          UNION ALL SELECT spec::text FROM templates UNION ALL SELECT row_to_json(o)::text FROM api_operations o`,
      )
    ).map((row) => row.text)

  test('sandbox, snapshot and template rows hold no secret plaintext, and nodes still get it', async () => {
    const since = ctx.nodes.calls.length
    const made = (await (
      await ctx.request('/sandboxes', 'POST', spec, 'sealed-create')
    ).json()) as {
      id: string
    }
    const retry = await ctx.request('/sandboxes', 'POST', spec, 'sealed-create')
    expect(((await retry.json()) as { id: string }).id).toBe(made.id)
    const snapshot = await ctx.request(
      `/sandboxes/${made.id}/snapshots`,
      'POST',
    )
    expect(snapshot.ok).toBe(true)
    const fork = await ctx.request(
      `/snapshots/${((await snapshot.json()) as { id: string }).id}/sandboxes`,
      'POST',
      {},
    )
    expect(fork.status).toBe(StatusCodes.CREATED)
    expect(
      (await ctx.request('/templates', 'POST', { name: 'sealed', spec }))
        .status,
    ).toBe(StatusCodes.CREATED)
    expect(
      (await ctx.request('/templates', 'POST', { name: 'sealed', spec }))
        .status,
    ).toBe(StatusCodes.CREATED)
    expect(
      ctx.nodes.calls
        .slice(since)
        .some((call) => JSON.stringify(call.body ?? null).includes(SECRET)),
    ).toBe(true)
    const texts = await stored()
    expect(texts.length).toBeGreaterThan(0)
    for (const text of texts) expect(text).not.toContain(SECRET)
  })

  test('deleting one snapshot clears its sealed secrets', async () => {
    const made = (await (
      await ctx.request('/sandboxes', 'POST', spec)
    ).json()) as { id: string }
    const snapshot = (await (
      await ctx.request(`/sandboxes/${made.id}/snapshots`, 'POST')
    ).json()) as {
      id: string
    }
    expect(
      (
        await ctx.request(
          `/sandboxes/${made.id}/snapshots/${snapshot.id}`,
          'DELETE',
        )
      ).status,
    ).toBeLessThan(StatusCodes.BAD_REQUEST)
    const [row] = await rows<{ secrets: unknown; deleted: boolean }>(
      ctx.db,
      sql`SELECT spec->'secrets' AS secrets, deleted_at IS NOT NULL AS deleted FROM sandbox_snapshots WHERE id=${snapshot.id}`,
    )
    expect(row?.deleted).toBe(true)
    expect(row?.secrets ?? null).toBeNull()
  })

  test('a sealed spec moved to another sandbox does not open there', async () => {
    const from = (await (
      await ctx.request('/sandboxes', 'POST', spec)
    ).json()) as { id: string }
    const to = (await (
      await ctx.request('/sandboxes', 'POST', {
        ...spec,
        secrets: { TOKEN: 'other' },
      })
    ).json()) as {
      id: string
    }
    await ctx.db.execute(
      sql`UPDATE sandboxes SET spec=(SELECT spec FROM sandboxes WHERE id=${from.id}) WHERE id=${to.id}`,
    )
    await expect(ctx.boxes.record(to.id, 'default')).rejects.toThrow()
    expect((await ctx.boxes.record(from.id, 'default')).spec.secrets).toEqual({
      TOKEN: SECRET,
    })
  })

  test('a record in an earlier format fails alone and clearly; an empty map holds no secrets', async () => {
    const old = (await (
      await ctx.request('/sandboxes', 'POST', spec)
    ).json()) as { id: string }
    const plain = (await (
      await ctx.request('/sandboxes', 'POST', { ...spec, secrets: {} })
    ).json()) as {
      id: string
    }
    await ctx.db.execute(
      sql`UPDATE sandboxes SET spec=jsonb_set(spec,'{secrets}','{"TOKEN":"stored-in-plaintext"}') WHERE id=${old.id}`,
    )
    await ctx.db.execute(
      sql`UPDATE sandboxes SET spec=jsonb_set(spec,'{secrets}','{}') WHERE id=${plain.id}`,
    )
    const listed = await ctx.request('/sandboxes')
    expect(listed.status).toBe(StatusCodes.OK)
    const ids = (await listed.json()) as
      | { sandboxes?: Array<{ id: string }> }
      | Array<{ id: string }>
    expect(JSON.stringify(ids)).toContain(old.id)
    expect((await ctx.request(`/sandboxes/${old.id}`)).status).toBe(
      StatusCodes.OK,
    )
    const refused = await ctx.request(`/sandboxes/${old.id}/sleep`, 'POST')
    expect(refused.status).toBe(StatusCodes.CONFLICT)
    const body = (await refused.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('secrets_unreadable')
    expect(body.error.message).toContain('earlier format')
    expect(body.error.message).toContain('recreate the sandbox')
    expect(
      (await ctx.request(`/sandboxes/${plain.id}/sleep`, 'POST')).status,
    ).toBe(StatusCodes.OK)
    expect(
      (await ctx.request(`/sandboxes/${plain.id}/wake`, 'POST')).status,
    ).toBe(StatusCodes.OK)
    expect(
      (await ctx.request(`/sandboxes/${old.id}`, 'DELETE')).status,
    ).toBeLessThan(StatusCodes.BAD_REQUEST)
    await ctx.request(`/sandboxes/${plain.id}`, 'DELETE')
  })

  test('a template in an earlier format is left cold while every other one warms', async () => {
    expect(
      (await ctx.request('/templates', 'POST', { name: 'earlier', spec }))
        .status,
    ).toBe(StatusCodes.CREATED)
    await ctx.db.execute(
      sql`UPDATE templates SET spec=jsonb_set(spec,'{secrets}','{"TOKEN":"stored-in-plaintext"}') WHERE name='earlier'`,
    )
    await ctx.db.execute(
      sql`DELETE FROM template_copies WHERE template=(SELECT id FROM templates WHERE name='earlier')`,
    )
    const fresh = await ctx.request('/templates', 'POST', {
      name: 'later',
      spec,
    })
    expect(fresh.status).toBe(StatusCodes.CREATED)
    expect(
      ((await fresh.json()) as { copies: Array<{ ready: boolean }> }).copies[0]
        ?.ready,
    ).toBe(true)
    const again = await ctx.request('/templates', 'POST', {
      name: 'earlier',
      spec,
    })
    expect(again.status).toBe(StatusCodes.CONFLICT)
    expect(
      ((await again.json()) as { error: { code: string } }).error.code,
    ).toBe('secrets_unreadable')
  })

  test('the digest stored of a spec sent is keyed, never a plain hash of its secrets', async () => {
    const made = (await (
      await ctx.request('/sandboxes', 'POST', spec)
    ).json()) as { id: string }
    // A wake sends, and stores the digest of, the spec as read back from the record.
    expect(
      (await ctx.request(`/sandboxes/${made.id}/sleep`, 'POST')).status,
    ).toBe(StatusCodes.OK)
    expect(
      (await ctx.request(`/sandboxes/${made.id}/wake`, 'POST')).status,
    ).toBe(StatusCodes.OK)
    const placed = await one<{ sent_digest: string | null }>(
      ctx.db,
      sql`SELECT sent_digest FROM fleet_placements WHERE workload=${made.id}`,
    )
    const sent = runtimeSpec((await ctx.boxes.record(made.id, 'default')).spec)
    const unkeyed = createHash('sha256')
      .update(JSON.stringify(sent))
      .digest('hex')
    expect(placed?.sent_digest).toBeTruthy()
    expect(placed?.sent_digest).not.toBe(unkeyed)
    await ctx.request(`/sandboxes/${made.id}`, 'DELETE')
  })

  test('a create retried after the sealing key rotates replays its first answer', async () => {
    const boxes = ctx.boxes as unknown as { seal: SecretSeal }
    const original = boxes.seal
    const digests = freshDigestKey()
    const before = newSecretKey()
    try {
      boxes.seal = new SecretSeal(keyRing(before), digests)
      const first = (await (
        await ctx.request('/sandboxes', 'POST', spec, 'rotating-create')
      ).json()) as {
        id: string
      }
      boxes.seal = new SecretSeal(
        keyRing(`${newSecretKey()},${before}`),
        digests,
      )
      const retry = await ctx.request(
        '/sandboxes',
        'POST',
        spec,
        'rotating-create',
      )
      expect(retry.status).toBe(StatusCodes.CREATED)
      expect(((await retry.json()) as { id: string }).id).toBe(first.id)
      await ctx.request(`/sandboxes/${first.id}`, 'DELETE')
    } finally {
      boxes.seal = original
    }
  })

  test('one sandbox whose secrets do not open never stops its project freezing or being removed', async () => {
    const projects = new Projects(
      ctx.boxes.projects as ProjectAdmission,
      ctx.boxes,
    )
    const project = (await projects.create('sealed-freeze')).id
    const make = (secrets: Record<string, string>) =>
      ctx.model.create(project, makeSchema.parse({ ...spec, secrets }))
    const unreadable = await make({ TOKEN: SECRET })
    const normal = await make({ TOKEN: 'readable' })
    await ctx.db.execute(
      sql`UPDATE sandboxes SET spec=jsonb_set(spec,'{secrets}','{"TOKEN":"stored-in-plaintext"}') WHERE id=${unreadable.id}`,
    )
    const states = () =>
      rows<{ id: string; state: string; deleted: boolean }>(
        ctx.db,
        sql`SELECT id, state, deleted_at IS NOT NULL AS deleted FROM sandboxes WHERE project=${project} ORDER BY id`,
      )
    expect((await states()).map((row) => row.state)).toEqual([
      'running',
      'running',
    ])
    await projects.freeze(project)
    expect(await states()).toEqual(
      [unreadable.id, normal.id]
        .sort()
        .map((id) => ({ id, state: 'stopped', deleted: false })),
    )
    expect(await projects.remove(project)).toEqual({ existed: true })
    expect((await states()).map((row) => row.deleted)).toEqual([true, true])
  })
})
