// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Route acknowledgments and session activity over real Postgres, authenticated with the separate edge token. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../src/durations.ts'
import { edgeApi } from '../src/edge-api.ts'
import { ROUTES_WAIT_HEADER } from '../src/edge-headers.ts'
import { ROUTES_WAIT_MS } from '../src/edge-routed.ts'
import { EdgeService } from '../src/edge-service.ts'
import { createKey } from '../src/keys.ts'
import { one } from '../src/sql.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

describe.skipIf(!hasDatabase)('edge control', () => {
  let ctx: Awaited<ReturnType<typeof publicContext>>, service: EdgeService
  const token = 'edge-token-for-real-postgres-tests'
  beforeAll(async () => {
    ctx = await publicContext()
    service = new EdgeService(ctx.db, ctx.boxes, 'sandboxes.test')
  })
  afterAll(async () => {
    await ctx?.close()
  })
  test('running waits for the counted edge to acknowledge the route, then sleep routes nowhere', async () => {
    const app = edgeApi(service, token)
    const ask = (path: string, held?: number) =>
      app.request(`http://c${path}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-edge-id': 'edge',
          ...(held === undefined ? {} : { 'x-routes-held': String(held) }),
        },
      })
    expect((await app.request('http://c/routes')).status).toBe(
      StatusCodes.UNAUTHORIZED,
    )
    await ask('/routes')
    let completed = false
    const creation = Promise.resolve(
      ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
        ports: [{ name: 'http', port: 8080, audience: 'public' }],
      }),
    ).then(async (response) => {
      completed = true
      return (await response.json()) as { id: string; state: string }
    })
    let pending: { id: string } | null = null
    while (!pending) {
      pending = await one(
        ctx.db,
        sql`SELECT id FROM sandboxes WHERE state='running'`,
      )
      if (!pending) await Bun.sleep(SECOND_MS / 100)
    }
    expect(completed).toBe(false)
    const list = await service.routes()
    expect(list.routes[0]?.state).toBeUndefined()
    expect((await ctx.model.view(pending.id, 'default')).state).toBe('starting')
    await ask('/routes', list.version)
    const made = await creation
    expect(made.state).toBe('running')
    expect((await ctx.model.view(made.id, 'default')).state).toBe('running')
    await ctx.boxes.sleep(made.id)
    expect((await service.routes()).routes[0]?.destination).toBe('0.0.0.0:0')
    expect((await service.wake(`${made.id}:http`)).outcome).toBe('ready')
    const current = await ctx.boxes.get(made.id)
    await service.session('edge', {
      id: 'connection',
      sandbox: made.id,
      epoch: current.epoch ?? 0,
      event: 'connect',
    })
    expect(
      await one(
        ctx.db,
        sql`SELECT 1 FROM sandbox_sessions WHERE sandbox=${made.id}`,
      ),
    ).not.toBeNull()
    await service.session('edge', {
      id: 'connection',
      sandbox: made.id,
      epoch: current.epoch ?? 0,
      event: 'disconnect',
    })
    expect(
      await one(
        ctx.db,
        sql`SELECT 1 FROM sandbox_sessions WHERE sandbox=${made.id}`,
      ),
    ).toBeNull()
    await ctx.boxes.delete(made.id)
    await ctx.db.execute(sql`DELETE FROM edges WHERE id='edge'`)
  })
  test('an ask for an unchanged list that offers a wait is held until a sandbox changes', async () => {
    const app = edgeApi(service, token)
    const ask = (headers: Record<string, string> = {}) =>
      app.request('http://c/routes', {
        headers: {
          authorization: `Bearer ${token}`,
          'x-edge-id': 'waiter',
          ...headers,
        },
      })
    const made = (await (
      await ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
        ports: [{ name: 'http', port: 8080, audience: 'public' }],
      })
    ).json()) as { id: string }
    const etag = (await ask()).headers.get('etag') ?? ''
    const quietMs = SECOND_MS / 5
    const quiet = performance.now()
    const unchanged = await ask({
      'if-none-match': etag,
      [ROUTES_WAIT_HEADER]: String(quietMs),
    })
    expect(unchanged.status).toBe(StatusCodes.NOT_MODIFIED)
    expect(unchanged.headers.get(ROUTES_WAIT_HEADER)).toBe(String(quietMs))
    expect(performance.now() - quiet).toBeGreaterThanOrEqual(quietMs * 0.9)
    // An ask without a wait is answered at once, as before.
    expect((await ask({ 'if-none-match': etag })).status).toBe(
      StatusCodes.NOT_MODIFIED,
    )
    // The wait is capped; a sleep in this instance ends it with the list that says so.
    const held = ask({
      'if-none-match': etag,
      [ROUTES_WAIT_HEADER]: String(10 * ROUTES_WAIT_MS),
    })
    await Bun.sleep(SECOND_MS / 10)
    await ctx.boxes.sleep(made.id)
    const answer = await held
    expect(answer.status).toBe(StatusCodes.OK)
    expect(answer.headers.get(ROUTES_WAIT_HEADER)).toBe(String(ROUTES_WAIT_MS))
    const { routes } = (await answer.json()) as {
      routes: Array<{ sandbox: string; state?: string }>
    }
    expect(routes.find((r) => r.sandbox === made.id)?.state).toBe('asleep')
    await ctx.boxes.delete(made.id)
    await ctx.db.execute(sql`DELETE FROM edges WHERE id='waiter'`)
  })
  test('raw port reservations stay quarantined after delete and host collisions are refused', async () => {
    const spec = {
      image: 'alpine:3.22',
      ports: [{ name: 'raw', port: 9090, audience: 'public', front: 'port' }],
    }
    const first = (await (
      await ctx.request('/sandboxes', 'POST', spec)
    ).json()) as {
      id: string
      endpoints: Array<{ publicPort: number }>
    }
    await ctx.boxes.delete(first.id)
    const second = (await (
      await ctx.request('/sandboxes', 'POST', spec)
    ).json()) as typeof first
    expect(second.endpoints[0]?.publicPort).toBeGreaterThan(
      first.endpoints[0]?.publicPort ?? 0,
    )
    const bad = await ctx.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
      ports: [
        { name: 'one', port: 8080, audience: 'public' },
        { name: 'two', port: 8081, audience: 'public' },
      ],
    })
    expect(bad.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    await ctx.boxes.delete(second.id)
  })
  test("a public hostname answers for one sandbox, and a TLS port stays in the edge's range", async () => {
    const other = await createKey(ctx.db, 'other', 'test')
    const make = (ports: unknown[], key = ctx.credential.key) =>
      ctx.app.request('http://control.test/v1/sandboxes', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ image: 'alpine:3.22', ports }),
      })
    const shop = (await (
      await make([
        { name: 'web', port: 8080, audience: 'public', alias: 'shop' },
      ])
    ).json()) as { id: string }
    // Another project can't take the same name on the TLS front, its own id or its port hosts.
    for (const ports of [
      [
        {
          name: 'web',
          port: 443,
          audience: 'public',
          front: 'tls',
          alias: 'shop',
        },
      ],
      [{ name: 'web', port: 8080, audience: 'public', alias: shop.id }],
      [
        {
          name: 'web',
          port: 8080,
          audience: 'public',
          alias: `${shop.id}-8080`,
        },
      ],
    ]) {
      const refused = await make(ports, other.key)
      expect(refused.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    }
    // A sandbox still serves one name on both of its own fronts.
    const both = (await (
      await make([
        { name: 'web', port: 8080, audience: 'public', alias: 'both' },
        {
          name: 'tls',
          port: 8443,
          audience: 'public',
          front: 'tls',
          alias: 'both',
        },
      ])
    ).json()) as { id: string; endpoints: Array<{ hostname?: string }> }
    expect(both.endpoints.map((e) => e.hostname)).toEqual([
      'both.sandboxes.test',
      'both.sandboxes.test',
    ])
    // A TLS port of its own is published only inside the operator's range.
    const outside = await make(
      [{ name: 'ssh', port: 22, audience: 'public', tls: true }],
      other.key,
    )
    expect(outside.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const inside = (await (
      await make(
        [{ name: 'tls', port: 20050, audience: 'public', tls: true }],
        other.key,
      )
    ).json()) as { id: string; endpoints: Array<{ publicPort?: number }> }
    expect(inside.endpoints[0]?.publicPort).toBe(20050)
    for (const id of [shop.id, both.id]) await ctx.boxes.delete(id)
    await ctx.boxes.delete(inside.id)
  })
})
