// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The edge's reports over HTTP, as the edge sends them, against real Postgres: its token and id,
 * sessions, visits, wakes and the idle hint that puts a sandbox to sleep or deletes it. Route
 * lists and their acknowledgment are edge-api.test.ts's.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { edgeApi } from '../src/edge-api.ts'
import { EDGE_ID_HEADER, ROUTES_HELD_HEADER } from '../src/edge-headers.ts'
import { EdgeService } from '../src/edge-service.ts'
import { rows } from '../src/sql.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

describe.skipIf(!hasDatabase)('edge reports', () => {
  let ctx: Awaited<ReturnType<typeof publicContext>>
  let app: ReturnType<typeof edgeApi>
  const token = 'edge-token-for-edge-report-tests'
  const edge = 'edge-reports'
  const send = (path: string, body?: unknown, headers = {}) =>
    app.request(`http://control.test${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        [EDGE_ID_HEADER]: edge,
        'content-type': 'application/json',
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
  const make = async (spec: Record<string, unknown> = {}) => {
    const made = await ctx.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
      ports: [{ name: 'web', port: 8080, audience: 'public' }],
      ...spec,
    })
    expect(made.status).toBe(StatusCodes.CREATED)
    const { id } = (await made.json()) as { id: string }
    return { id, epoch: (await ctx.boxes.get(id)).epoch ?? 0 }
  }
  /** As if the sandbox's idle time had passed since anything last touched it. */
  const longIdle = (id: string) =>
    ctx.db.execute(
      sql`UPDATE sandboxes SET activity_at=now()-interval '1 day' WHERE id=${id}`,
    )
  const state = async (id: string) =>
    (
      await rows<{ state: string; deleted: boolean }>(
        ctx.db,
        sql`SELECT state, deleted_at IS NOT NULL AS deleted FROM sandboxes WHERE id=${id}`,
      )
    )[0]
  const kinds = async (id: string) =>
    (
      await rows<{ kind: string }>(
        ctx.db,
        sql`SELECT kind FROM fleet_events WHERE workload=${id} ORDER BY id`,
      )
    ).map((e) => e.kind)

  beforeAll(async () => {
    ctx = await publicContext()
    app = edgeApi(new EdgeService(ctx.db, ctx.boxes, 'sandboxes.test'), token)
  })
  afterAll(async () => {
    await ctx?.close()
  })

  test('only the edge token and a bounded edge id reach the edge routes', async () => {
    const asked = (headers: Record<string, string>) =>
      app.request('http://control.test/routes', { headers })
    expect((await asked({})).status).toBe(StatusCodes.UNAUTHORIZED)
    expect(
      (
        await asked({
          authorization: `Bearer ${token}x`,
          [EDGE_ID_HEADER]: edge,
        })
      ).status,
    ).toBe(StatusCodes.UNAUTHORIZED)
    expect(
      (
        await asked({
          authorization: ctx.credential.key,
          [EDGE_ID_HEADER]: edge,
        })
      ).status,
    ).toBe(StatusCodes.UNAUTHORIZED)
    const unnamed = await asked({ authorization: `Bearer ${token}` })
    expect(unnamed.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(
      (
        await asked({
          authorization: `Bearer ${token}`,
          [EDGE_ID_HEADER]: 'e'.repeat(129),
        })
      ).status,
    ).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const tokenless = edgeApi(
      new EdgeService(ctx.db, ctx.boxes, 'sandboxes.test'),
    )
    expect(
      (
        await tokenless.request('http://control.test/routes', {
          headers: { authorization: 'Bearer ', [EDGE_ID_HEADER]: edge },
        })
      ).status,
    ).toBe(StatusCodes.UNAUTHORIZED)
    for (const held of ['-1', '1.5', 'many'])
      expect(
        (await send('/routes', undefined, { [ROUTES_HELD_HEADER]: held }))
          .status,
      ).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const malformed = await send('/wake', { sandbox: 'missing-route' })
    expect(malformed.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(await malformed.json()).toEqual({
      error: { code: 'invalid_request', message: 'Edge request refused' },
    })
    expect(
      (
        await send('/sessions', {
          id: 'x'.repeat(129),
          sandbox: 's',
          epoch: 1,
          event: 'connect',
        })
      ).status,
    ).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
  })

  test('a live session keeps an idle sandbox awake and the last disconnect lets it sleep', async () => {
    const { id, epoch } = await make({ idle: 60 })
    const session = { id: 'connection-1', sandbox: id, epoch }
    expect(
      (await send('/sessions', { ...session, event: 'connect' })).status,
    ).toBe(StatusCodes.NO_CONTENT)
    expect(
      (
        await send('/visits', {
          reports: [{ sandbox: id, event: 'connect' }],
        })
      ).status,
    ).toBe(StatusCodes.NO_CONTENT)
    await longIdle(id)
    expect((await send('/idle', { sandbox: id })).status).toBe(
      StatusCodes.NO_CONTENT,
    )
    expect(await state(id)).toEqual({ state: 'running', deleted: false })
    // A report from an earlier copy of the sandbox neither ends nor refreshes this one's session.
    await send('/sessions', {
      ...session,
      epoch: epoch - 1,
      event: 'disconnect',
    })
    expect(
      await rows(
        ctx.db,
        sql`SELECT 1 FROM sandbox_sessions WHERE sandbox=${id}`,
      ),
    ).toHaveLength(1)
    expect(
      (await send('/sessions', { ...session, event: 'disconnect' })).status,
    ).toBe(StatusCodes.NO_CONTENT)
    await send('/visits', {
      reports: [{ sandbox: id, event: 'disconnect', bytesUp: 5, bytesDown: 7 }],
    })
    // The disconnect itself is activity: the sandbox stays up for its idle time after it.
    await send('/idle', { sandbox: id })
    expect(await state(id)).toEqual({ state: 'running', deleted: false })
    await longIdle(id)
    expect((await send('/idle', { sandbox: id })).status).toBe(
      StatusCodes.NO_CONTENT,
    )
    expect(await state(id)).toEqual({ state: 'sleeping', deleted: false })
    const seen = await kinds(id)
    for (const kind of [
      'edge.connect',
      'edge.disconnect',
      'edge.idle',
      'sandbox.idle_slept',
    ])
      expect(seen).toContain(kind)
    const [visit] = await rows<{ data: unknown }>(
      ctx.db,
      sql`SELECT data FROM fleet_events WHERE workload=${id} AND kind='edge.disconnect'`,
    )
    expect(visit?.data).toEqual({ bytesUp: 5, bytesDown: 7 })
    await ctx.boxes.delete(id)
  })

  test('an idle hint deletes a sandbox made to go when idle and leaves one without idle running', async () => {
    const going = await make({ idle: 60, autoDelete: true })
    const kept = await make()
    await longIdle(going.id)
    await longIdle(kept.id)
    await send('/idle', { sandbox: going.id })
    await send('/idle', { sandbox: kept.id })
    expect((await state(going.id))?.deleted).toBe(true)
    expect(await kinds(going.id)).toContain('sandbox.idle_deleted')
    expect(await state(kept.id)).toEqual({ state: 'running', deleted: false })
    // Reports about a sandbox that is gone are accepted and change nothing.
    expect((await send('/idle', { sandbox: going.id })).status).toBe(
      StatusCodes.NO_CONTENT,
    )
    expect(
      (
        await send('/sessions', {
          id: 'late',
          sandbox: going.id,
          epoch: going.epoch,
          event: 'connect',
        })
      ).status,
    ).toBe(StatusCodes.NO_CONTENT)
    expect(
      await rows(
        ctx.db,
        sql`SELECT 1 FROM sandbox_sessions WHERE sandbox=${going.id}`,
      ),
    ).toHaveLength(0)
    await ctx.boxes.delete(kept.id)
  })

  test('a connection to a sleeping sandbox wakes it and gets its destination', async () => {
    const { id } = await make()
    const route = `${id}:web`
    const running = (await send('/wake', { route })) as Response
    const awake = (await running.json()) as {
      outcome: string
      destination: string
    }
    expect(awake.outcome).toBe('ready')
    await ctx.boxes.sleep(id)
    const ping = await send('/ping-wake', { route })
    expect(await ping.json()).toEqual({ waking: true })
    let answer = (await (await send('/wake', { route })).json()) as {
      outcome: string
      destination?: string
      epoch?: number
    }
    while (answer.outcome === 'starting')
      answer = (await (await send('/wake', { route })).json()) as typeof answer
    expect(answer.outcome).toBe('ready')
    expect(answer.destination).not.toBe('0.0.0.0:0')
    expect(answer.epoch).toBe((await ctx.boxes.get(id)).epoch ?? undefined)
    expect((await state(id))?.state).toBe('running')
    expect(await kinds(id)).toContain('sandbox.woken')
    expect(await (await send('/ping-wake', { route })).json()).toEqual({
      waking: false,
    })
    await ctx.boxes.delete(id)
    expect(await (await send('/wake', { route })).json()).toEqual({
      outcome: 'denied',
      reason: 'unknown',
    })
    expect(await (await send('/ping-wake', { route })).json()).toEqual({
      waking: false,
    })
  })
})
