// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Verify the public explanation history against the real database and lifecycle service. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import contract from '../openapi/hermitbox.openapi.json'
import { EdgeService } from '../src/edge-service.ts'
import { createKey } from '../src/keys.ts'
import { event } from '../src/sql.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

test.skipIf(!hasDatabase)(
  'sandbox why reports manual, idle and edge causes without waking it',
  async () => {
    const ctx = await publicContext()
    const calls: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        calls.push(request.method)
        return ctx.app.fetch(request)
      },
    })
    try {
      const made = await ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
        ports: [{ name: 'web', port: 8080, audience: 'public' }],
      })
      expect(made.status).toBe(StatusCodes.CREATED)
      const { id } = await made.json()
      const url = new URL(`/v1/sandboxes/${id}/why`, server.url)
      for (const op of ['sleep', 'wake'])
        expect(
          (await ctx.request(`/sandboxes/${id}/${op}`, 'POST')).status,
        ).toBe(StatusCodes.OK)
      await ctx.db.execute(
        sql`UPDATE sandboxes SET activity_at=now()-interval '1 day',spec=jsonb_set(spec,'{idle}','1') WHERE id=${id}`,
      )
      await ctx.boxes.sleepIfIdle(id)
      const edge = new EdgeService(ctx.db, ctx.boxes, 'sandboxes.test')
      const sleeping = (await edge.routes()).routes.find(
        (r) => r.sandbox === id,
      )
      if (!sleeping?.state)
        throw new Error('Expected an edge route to the sleeping sandbox')
      await edge.wake(sleeping.id)
      const other = await createKey(ctx.db, 'other', 'other')
      const foreign = await fetch(url, {
        headers: { authorization: `Bearer ${other.key}` },
      })
      expect(foreign.status).toBe(StatusCodes.NOT_FOUND)
      const child = Bun.spawn(
        [process.execPath, 'cli/src/main.ts', 'sandbox', 'why', id],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            HERMITBOX_API_URL: server.url.href,
            HERMITBOX_API_KEY: ctx.credential.key,
          },
        },
      )
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ code, err }).toEqual({ code: 0, err: '' })
      const { decisions } = JSON.parse(out)
      expect(decisions.map((d: { reason: string }) => d.reason)).toEqual([
        'edge_request',
        'idle_timeout',
        'wake_request',
        'sleep_request',
      ])
      expect(
        decisions.every(
          (d: { at: string; message: string }) =>
            Number.isFinite(Date.parse(d.at)) && d.message.length > 0,
        ),
      ).toBe(true)
      expect(calls.every((method) => method === 'GET')).toBe(true)
    } finally {
      server.stop(true)
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'sandbox why exposes scheduler refusal classes and omits unrelated diagnostics',
  async () => {
    const ctx = await publicContext()
    try {
      const { id } = await (
        await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          start: false,
        })
      ).json()
      await event(ctx.db, 'placement.refused', {
        workload: id,
        data: {
          considered: [
            {
              node: 'private-node-id',
              name: 'private-node-name',
              refusalKind: 'memory',
              reason: 'operator-only detail',
            },
          ],
        },
      })
      await event(ctx.db, 'placement.restored', {
        workload: id,
        data: { from: 'private-archive-id' },
      })
      const response = await ctx.request(`/sandboxes/${id}/why`)
      expect(response.status).toBe(StatusCodes.OK)
      const text = await response.text()
      expect(text).not.toMatch(/private-|operator-only/)
      expect(JSON.parse(text).decisions).toMatchObject([
        { reason: 'placement_restored' },
        { reason: 'placement_refused', refusals: ['memory'] },
      ])
    } finally {
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'public log queries reject malformed inputs before opening the stream',
  async () => {
    const ctx = await publicContext()
    try {
      // Running, so the invalid frame below comes from its agent, not its stored log.
      const { id } = await (
        await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
        })
      ).json()
      for (const query of [
        'tail=-1',
        'tail=1.5',
        'since=2026-02-31T00:00:00Z',
        'follow=typo',
      ]) {
        const response = await ctx.request(`/sandboxes/${id}/logs?${query}`)
        expect(response.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
        expect(response.headers.get('content-type')).toContain(
          'application/json',
        )
      }
      const peer = ctx.peers.get(id)
      if (!peer) throw new Error('Expected a registered workload agent')
      peer.logFrames.push({
        type: 'chunk',
        chunk: {
          at: 0,
          process: 'fixture',
          stream: 'stdout',
          bytes: 'invalid!',
        },
      })
      const response = await ctx.request(
        `/sandboxes/${id}/logs?tail=0&follow=false`,
      )
      expect(response.status).toBe(StatusCodes.OK)
      const failure = await response.json()
      expect(failure).toMatchObject({
        error: { code: 'not_running', message: 'Log stream ended' },
      })
      const schema =
        contract.paths['/v1/sandboxes/{id}/logs'].get.responses['200'].content[
          'application/x-ndjson'
        ].schema
      expect(JSON.stringify(schema)).toContain('not_running')
    } finally {
      await ctx.close()
    }
  },
)
