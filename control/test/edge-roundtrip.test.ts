// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A visitor's requests through a running edge to a sandbox control serves over real Postgres: the
 * edge polls control's routes, relays to the sandbox's port, reports the visit and session, and a
 * request to the sandbox once it sleeps wakes it. The node is the test fleet's; the sandbox's port
 * is a local listener at the address the node reports for it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { AddressInfo } from 'node:net'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { StatusCodes } from 'http-status-codes'
import { startEdge } from '../../edge/src/agent.ts'
import { edgeConfig } from '../../edge/src/config.ts'
import { SECOND_MS } from '../src/durations.ts'
import { edgeApi } from '../src/edge-api.ts'
import { HTTP_FRONT_PORT } from '../src/edge-headers.ts'
import { EdgeService } from '../src/edge-service.ts'
import { heartbeat } from '../src/registry.ts'
import { SandboxUpkeep } from '../src/sandbox-upkeep.ts'
import { rows } from '../src/sql.ts'
import { beat, hasDatabase, registryOptions } from './nodes.ts'
import { publicContext } from './public-context.ts'

const token = 'edge-token-for-the-edge-roundtrip-test'

async function until(check: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 10 * SECOND_MS
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(SECOND_MS / 20)
  }
}

describe.skipIf(!hasDatabase)('a visitor through the edge', () => {
  let ctx: Awaited<ReturnType<typeof publicContext>>
  let control: ReturnType<typeof Bun.serve>
  let sandbox: ReturnType<typeof Bun.serve>
  let edge: Awaited<ReturnType<typeof startEdge>>
  let visits = 0
  let sessionReports = 0

  beforeAll(async () => {
    ctx = await publicContext()
    // The node reports its edge address as this host, where the sandbox's port listens.
    await heartbeat(
      ctx.db,
      registryOptions(),
      ctx.node.id,
      ctx.node.sha,
      beat(ctx.node, 'public', 1_000, ctx.nodes.reports(ctx.node.id), {
        features: [
          'default-tier-container',
          'tier-container',
          'tier-container:agent',
          'files',
          'placement-epochs',
          'data-transfer',
          'local-snapshots',
          'export-exclude',
          'execution-lease',
        ],
        addresses: {
          api: '10.0.0.1:7443',
          edge: '127.0.0.1',
          control: '127.0.0.1',
        },
      }),
    )
    await ctx.boxes.engine.refreshRegistry()
    sandbox = Bun.serve({
      hostname: '127.0.0.1',
      // Any free port: a fixed one can be taken by another socket on the machine.
      port: 0,
      fetch: () => {
        visits++
        return new Response('hello from the sandbox')
      },
    })
    // The test fleet's node gives the sandbox's port the one it listens on.
    ctx.nodes.nextPort = sandbox.port as number
    const app = new Hono()
    app.route(
      '/edge/v1',
      edgeApi(new EdgeService(ctx.db, ctx.boxes, 'sandboxes.test'), token),
    )
    control = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // Each connect report arrives late, so a disconnect sent beside it would land first.
      fetch: async (request) => {
        if (new URL(request.url).pathname !== '/edge/v1/sessions')
          return app.fetch(request)
        const report = (await request.clone().json()) as { event: string }
        if (report.event === 'connect') await Bun.sleep(SECOND_MS / 4)
        const answer = await app.fetch(request)
        sessionReports++
        return answer
      },
    })
    edge = await startEdge(
      edgeConfig({
        HERMITBOX_CONTROL_URL: control.url.href,
        HERMITBOX_EDGE_TOKEN: token,
        HERMITBOX_EDGE_ID: 'roundtrip-edge',
        HERMITBOX_EDGE_HOST: '127.0.0.1',
        HERMITBOX_EDGE_HTTP_ONLY: '1',
        HERMITBOX_EDGE_HTTP_PORT: '0',
        HERMITBOX_EDGE_METRICS_PORT: '0',
      }),
    )
  })
  afterAll(async () => {
    await edge?.stop()
    control?.stop(true)
    sandbox?.stop(true)
    await ctx?.close()
  })

  test('a request reaches the sandbox, its visit is recorded, and once asleep a request wakes it', async () => {
    const made = await ctx.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
      idle: 60,
      ports: [{ name: 'web', port: 8080, audience: 'public' }],
    })
    expect(made.status).toBe(StatusCodes.CREATED)
    const { id, endpoints } = (await made.json()) as {
      id: string
      endpoints: Array<{ hostname: string }>
    }
    const hostname = endpoints[0]?.hostname as string
    const listener = edge.listeners.get(`http:${HTTP_FRONT_PORT}`)
    if (!listener) throw new Error('The edge has no HTTP front')
    const front = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/`
    const visit = async () =>
      (
        await fetch(front, {
          headers: { host: hostname, connection: 'close' },
          keepalive: false,
        })
      ).text()
    const kinds = async () =>
      (
        await rows<{ kind: string }>(
          ctx.db,
          sql`SELECT kind FROM fleet_events WHERE workload=${id} ORDER BY id`,
        )
      ).map((e) => e.kind)

    expect(await visit()).toBe('hello from the sandbox')
    expect(visits).toBe(1)
    await until(
      async () => (await kinds()).includes('edge.idle'),
      'the edge to report the visit ended',
    )
    expect(await kinds()).toEqual(
      expect.arrayContaining(['edge.connect', 'edge.disconnect', 'edge.idle']),
    )
    await until(
      async () => sessionReports >= 2,
      'both session reports to reach control',
    )
    await until(
      async () =>
        (
          await rows(
            ctx.db,
            sql`SELECT 1 FROM sandbox_sessions WHERE sandbox=${id}`,
          )
        ).length === 0,
      'the session to end',
    )

    // Its idle time passes with nobody connected: upkeep puts it to sleep, and the edge learns so.
    await ctx.db.execute(
      sql`UPDATE sandboxes SET activity_at=now()-interval '1 day' WHERE id=${id}`,
    )
    await new SandboxUpkeep(ctx.boxes).upkeep()
    expect((await ctx.boxes.record(id)).state).toBe('sleeping')
    await until(
      async () => edge.table.held.get(`${id}:web`)?.state === 'asleep',
      'the edge to hold the sleeping route',
    )

    expect(await visit()).toBe('hello from the sandbox')
    expect(visits).toBe(2)
    expect((await ctx.boxes.record(id)).state).toBe('running')
    const [woken] = await rows<{ data: { source: string } }>(
      ctx.db,
      sql`SELECT data FROM fleet_events WHERE workload=${id} AND kind='sandbox.woken'`,
    )
    expect(woken?.data.source).toBe('edge')
    const metrics = await (
      await fetch(new URL('/metrics', edge.status.url))
    ).text()
    expect(metrics).toContain('hermitbox_edge_wakes_total{reason="ready"} 2')
    expect(metrics).toContain(
      'hermitbox_edge_wake_answers_total{reason="ready"}',
    )

    // Once deleted, its name leads nowhere.
    await ctx.boxes.delete(id)
    await until(
      async () => !edge.table.held.has(`${id}:web`),
      'the edge to drop the route',
    )
    await expect(visit()).rejects.toThrow()
    expect(visits).toBe(2)
  })
})
