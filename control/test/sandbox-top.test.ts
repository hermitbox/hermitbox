// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Stream real PostgreSQL observations through the HTTP service, SDK and installed CLI entry point. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { ndjson } from '../../sdk/typescript/src/transport.ts'
import { createKey } from '../src/keys.ts'
import { jsonb } from '../src/sql.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

test.skipIf(!hasDatabase)(
  'sandbox top reads retained measurements in order without waking the sandbox',
  async () => {
    const ctx = await publicContext()
    const calls: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        calls.push(`${request.method} ${new URL(request.url).pathname}`)
        return ctx.app.fetch(request)
      },
    })
    try {
      const response = await ctx.request(
        '/sandboxes',
        'POST',
        { image: 'alpine:3.22', start: false },
        'top-history',
      )
      expect(response.status).toBe(StatusCodes.CREATED)
      const { id } = (await response.json()) as { id: string }
      const from = '2026-11-01T01:00:00.000Z'
      const next = '2026-11-01T01:01:00.000Z'
      const sample = {
        cpuCores: 0.12,
        memoryBytes: 1024,
        dataUsedBytes: 512,
        networkRxBytes: 200,
        networkTxBytes: null,
      }
      await ctx.db.execute(
        sql`INSERT INTO sandbox_metrics(sandbox,at,metrics) VALUES (${id},${next},${jsonb({ ...sample, cpuCores: 0.13 })}),(${id},${from},${jsonb(sample)})`,
      )
      const child = Bun.spawn(
        [
          process.execPath,
          'cli/src/main.ts',
          'sandbox',
          'top',
          id,
          '--since',
          from,
          '--once',
        ],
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
      expect(
        out
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toEqual([
        { at: from, metrics: sample },
        { at: next, metrics: { ...sample, cpuCores: 0.13 } },
      ])
      expect(
        await (await ctx.request(`/sandboxes/${id}/metrics`)).json(),
      ).toEqual({
        at: next,
        metrics: { ...sample, cpuCores: 0.13 },
      })
      expect(
        await (
          await ctx.request(`/sandboxes/${id}/metrics?since=${from}`)
        ).json(),
      ).toEqual({
        samples: [
          { at: from, metrics: sample },
          { at: next, metrics: { ...sample, cpuCores: 0.13 } },
        ],
      })
      expect(calls.every((method) => method.startsWith('GET '))).toBe(true)
      expect(calls).toContain(`GET /v1/sandboxes/${id}/metrics/stream`)
      expect(
        (
          await ctx.request(
            `/sandboxes/${id}/metrics/stream?since=bad&follow=false`,
          )
        ).status,
      ).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    } finally {
      server.stop(true)
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'metrics follow emits a newly observed measurement and hides it from other projects',
  async () => {
    const ctx = await publicContext()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: ctx.app.fetch,
    })
    try {
      const { id } = (await (
        await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          start: false,
        })
      ).json()) as { id: string }
      const url = new URL(`/v1/sandboxes/${id}/metrics/stream`, server.url)
      const other = await createKey(ctx.db, 'other', 'other')
      expect(
        (
          await fetch(url, {
            headers: { authorization: `Bearer ${other.key}` },
          })
        ).status,
      ).toBe(StatusCodes.NOT_FOUND)
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${ctx.credential.key}` },
        signal: AbortSignal.timeout(4000),
      })
      expect(response.status).toBe(StatusCodes.OK)
      const observations = ndjson(response)
      try {
        expect((await observations.next()).value).toEqual({
          at: null,
          metrics: null,
        })
        const at = '2026-11-01T01:00:00.000Z'
        await ctx.db.execute(
          sql`INSERT INTO sandbox_metrics(sandbox,at,metrics) VALUES (${id},${at},${jsonb({ cpuCores: null, networkRxBytes: 256 })})`,
        )
        expect((await observations.next()).value).toEqual({
          at,
          metrics: { cpuCores: null, networkRxBytes: 256 },
        })
      } finally {
        await observations.return(undefined)
      }
    } finally {
      server.stop(true)
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'top preserves a live sandbox’s history past one day and across pages',
  async () => {
    const ctx = await publicContext()
    try {
      const { id } = await (
        await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          start: false,
        })
      ).json()
      await ctx.db.execute(sql`INSERT INTO sandbox_metrics(sandbox,at,metrics)
      SELECT ${id}, '2020-01-01T00:00:00Z'::timestamptz + n * interval '1 minute', jsonb_build_object('memoryBytes',n)
      FROM generate_series(0,2000) AS n`)
      await ctx.boxes.engine.upkeep()
      const kept = await ctx.db.execute(
        sql`SELECT count(*)::int AS n FROM sandbox_metrics WHERE sandbox=${id}`,
      )
      expect(kept.rows[0]?.n).toBe(2001)
      const response = await ctx.request(
        `/sandboxes/${id}/metrics/stream?since=2020-01-01T00:00:00Z&follow=false`,
      )
      expect(response.status).toBe(StatusCodes.OK)
      const rows: number[] = []
      for await (const sample of ndjson<{ metrics: { memoryBytes: number } }>(
        response,
      ))
        rows.push(sample.metrics.memoryBytes)
      expect(rows).toEqual(Array.from({ length: 2001 }, (_, i) => i))
      await ctx.boxes.delete(id, 'default')
      await ctx.boxes.engine.upkeep()
      const gone = await ctx.db.execute(
        sql`SELECT count(*)::int AS n FROM sandbox_metrics WHERE sandbox=${id}`,
      )
      expect(gone.rows[0]?.n).toBe(0)
    } finally {
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'metrics reject invalid calendar timestamps before opening the response',
  async () => {
    const ctx = await publicContext()
    try {
      const { id } = await (
        await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          start: false,
        })
      ).json()
      for (const since of ['0', '2026-02-31T00:00:00Z', 'not-a-date']) {
        for (const path of ['metrics/stream', 'metrics']) {
          const response = await ctx.request(
            `/sandboxes/${id}/${path}?${new URLSearchParams({ since, follow: 'false' })}`,
          )
          await response.body?.cancel()
          expect(response.status, `${path} since=${since}`).toBe(
            StatusCodes.UNPROCESSABLE_ENTITY,
          )
        }
      }
      for (const since of [
        '2024-02-29T11:00:00+03:00',
        '2024-02-29T08:00:00.123456Z',
      ]) {
        const response = await ctx.request(
          `/sandboxes/${id}/metrics/stream?${new URLSearchParams({ since, follow: 'false' })}`,
        )
        expect(response.status).toBe(StatusCodes.OK)
        expect(await response.text()).toBe('')
      }
    } finally {
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'metrics history pages past samples within one millisecond',
  async () => {
    const ctx = await publicContext()
    try {
      const response = await ctx.request(
        '/sandboxes',
        'POST',
        { image: 'alpine:3.22', start: false },
        'top-pages',
      )
      expect(response.status).toBe(StatusCodes.CREATED)
      const { id } = (await response.json()) as { id: string }
      // 2001 samples one microsecond apart: the first page's last one shares its millisecond with the next.
      await ctx.db.execute(
        sql`INSERT INTO sandbox_metrics(sandbox,at,metrics) SELECT ${id}, '2026-11-01T01:00:00Z'::timestamptz + n * interval '1 microsecond', jsonb_build_object('n', n) FROM generate_series(0, 2000) n`,
      )
      const stream = await ctx.request(
        `/sandboxes/${id}/metrics/stream?since=2026-11-01T00:00:00.000Z&follow=false`,
      )
      const samples = (await stream.text())
        .trim()
        .split('\n')
        .map(
          (line) => (JSON.parse(line) as { metrics: { n: number } }).metrics.n,
        )
      expect(samples).toEqual(Array.from({ length: 2001 }, (_, n) => n))
    } finally {
      await ctx.close()
    }
  },
)

test.skipIf(!hasDatabase)(
  'heartbeat metrics forward pids, throttling and CPU limits in the typed public schema',
  async () => {
    const { default: contract } = await import(
      '../openapi/hermitbox.openapi.json'
    )
    const { heartbeat } = await import('../src/registry.ts')
    const { beat, registryOptions, report } = await import('./nodes.ts')
    const metricsSchema = contract.components.schemas.SandboxMetrics
    expect(Object.keys(metricsSchema.properties).sort()).toEqual([
      'at',
      'cpuCores',
      'cpuLimitMillis',
      'cpuSecondsTotal',
      'cpuThrottledPeriods',
      'dataUsedBytes',
      'memoryBytes',
      'memoryLimitBytes',
      'memoryWorkingSetBytes',
      'networkRxBytes',
      'networkTxBytes',
      'pids',
      'pidsLimit',
    ])
    const ctx = await publicContext()
    try {
      const made = await ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
        start: false,
      })
      expect(made.status).toBe(StatusCodes.CREATED)
      const box = (await made.json()) as { id: string; epoch: number }
      const fullMetrics = {
        at: '2026-11-30T12:00:00Z',
        cpuCores: 0.42,
        cpuSecondsTotal: 12.5,
        cpuThrottledPeriods: 3,
        cpuLimitMillis: 1000,
        memoryBytes: 67_108_864,
        memoryWorkingSetBytes: 62_914_560,
        memoryLimitBytes: 268_435_456,
        pids: 9,
        pidsLimit: 128,
        networkRxBytes: 4096,
        networkTxBytes: 8192,
        dataUsedBytes: 16_384,
      }
      await heartbeat(
        ctx.db,
        registryOptions(),
        ctx.node.id,
        ctx.node.sha,
        beat(ctx.node, 'public', 10, [
          report(box.id, box.epoch, {
            state: 'running',
            metrics: fullMetrics,
          }),
        ]),
      )
      const latest = (await (
        await ctx.request(`/sandboxes/${box.id}/metrics`)
      ).json()) as { at: string | null; metrics: typeof fullMetrics | null }
      expect(latest.metrics).toEqual(fullMetrics)
      const streamed = await ctx.request(
        `/sandboxes/${box.id}/metrics/stream?follow=false`,
      )
      expect(streamed.status).toBe(StatusCodes.OK)
      const items = await Array.fromAsync(
        ndjson<{ at: string | null; metrics: typeof fullMetrics | null }>(
          streamed,
        ),
      )
      expect(items).toHaveLength(1)
      expect(items[0]?.metrics).toEqual(fullMetrics)
    } finally {
      await ctx.close()
    }
  },
)
