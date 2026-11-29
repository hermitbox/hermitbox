// SPDX-License-Identifier: AGPL-3.0-only
/** An authenticated project reads gateway observations without starting its sandbox. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { createKey } from '../src/keys.ts'
import { heartbeat } from '../src/registry.ts'
import { one } from '../src/sql.ts'
import type { WorkloadReport } from '../src/wire.ts'
import {
  beat,
  enrollNode,
  hasDatabase,
  registryOptions,
  testCa,
} from './nodes.ts'
import { publicContext } from './public-context.ts'

test.skipIf(!hasDatabase)(
  'why distinguishes an unobserved network from a gateway with no destinations',
  async () => {
    const ctx = await publicContext()
    try {
      const created = await ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
      })
      expect(created.status).toBe(201)
      const { id } = await created.json()
      const read = await ctx.request(`/sandboxes/${id}/why`)
      expect(read.status).toBe(200)
      expect((await read.json()).network).toEqual({
        coverage: 'unavailable',
        truncated: false,
        destinations: [],
      })
      const other = await createKey(ctx.db, 'another-project', 'common')
      const denied = await ctx.app.request(`/v1/sandboxes/${id}/why`, {
        headers: { authorization: `Bearer ${other.key}` },
      })
      expect(denied.status).toBe(404)
    } finally {
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'gateway history is fenced by placement, deduplicated and bounded over heartbeats',
  async () => {
    const ctx = await publicContext()
    try {
      const created = await ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
      })
      const { id } = await created.json()
      const copy = ctx.nodes
        .reports(ctx.node.id)
        .find((workload) => workload.id === id)
      expect(copy).toBeDefined()
      if (!copy) throw new Error('missing placed sandbox')
      const start = Date.UTC(2026, 0, 1)
      let seq = 1
      const snapshot = (hosts: string[], offset = 0) => ({
        truncated: false,
        destinations: hosts.map((host, i) => ({
          host,
          service: 'tls' as const,
          outcome: 'reached' as const,
          lastSeenMs: start + offset + i,
        })),
      })
      const send = (workload: WorkloadReport, node = ctx.node) =>
        heartbeat(
          ctx.db,
          registryOptions(),
          node.id,
          node.sha,
          beat(node, node.id === ctx.node.id ? 'public' : 'peer', ++seq, [
            workload,
          ]),
        )
      const view = async () =>
        (await (await ctx.request(`/sandboxes/${id}/why`)).json()).network
      await send({ ...copy, hostnameGateway: snapshot([]) })
      expect(await view()).toEqual({
        coverage: 'hostname-gateway',
        truncated: false,
        destinations: [],
      })
      const other = await enrollNode(ctx.db, await testCa(), 'other-node')
      await send(
        { ...copy, hostnameGateway: snapshot(['other.invalid']) },
        other,
      )
      await send({
        ...copy,
        epoch: 0,
        hostnameGateway: snapshot(['stale.invalid']),
      })
      await send({
        ...copy,
        supersededBy: 2,
        hostnameGateway: snapshot(['superseded.invalid']),
      })
      await send({
        ...copy,
        hostnameGateway: snapshot(['secrets.invalid/path?key=secret']),
      })
      expect((await view()).destinations).toEqual([])
      const raw = await one<{ stored: boolean }>(
        ctx.db,
        sql`SELECT report ? 'hostnameGateway' AS stored
        FROM fleet_observations WHERE node_id=${ctx.node.id} AND workload=${id}`,
      )
      expect(raw?.stored).toBe(false)
      const observed = { ...copy, hostnameGateway: snapshot(['ok.example']) }
      await send(observed)
      await send(observed)
      expect((await view()).destinations).toEqual([
        {
          host: 'ok.example',
          service: 'tls',
          outcome: 'reached',
          lastSeen: new Date(start).toISOString(),
        },
      ])
      for (let chunk = 0; chunk < 3; chunk++) {
        const hosts = Array.from(
          { length: 64 },
          (_, i) => `h${chunk * 64 + i}.example`,
        )
        await send({
          ...copy,
          hostnameGateway: snapshot(hosts, chunk * 64 + 1),
        })
      }
      const retained = await view()
      expect(retained.truncated).toBe(true)
      expect(retained.destinations).toHaveLength(128)
      expect(retained.destinations[0].host).toBe('h191.example')
      expect(retained.destinations.at(-1).host).toBe('h64.example')
    } finally {
      await ctx.close()
    }
  },
)
