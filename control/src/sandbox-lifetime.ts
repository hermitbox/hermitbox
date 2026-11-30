// SPDX-License-Identifier: AGPL-3.0-only
/** Public lifetime mutations serialize with lifecycle operations and preserve project ceilings.
 * Metrics are the last node observation and retained heartbeat samples, never estimates. */

import { setTimeout as pause } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from './database.ts'
import { SECOND_MS } from './durations.ts'
import { checkLimit } from './project-model.ts'
import { SandboxError, type Sandboxes } from './sandboxes.ts'
import { event, jsonb, one, rows, toDate } from './sql.ts'
import type { WorkloadMetrics } from './wire.ts'
// PostgreSQL can retain sub-millisecond samples. Normalize the offset without rounding the cutoff.
export const metricSince = z.iso
  .datetime({ offset: true })
  .transform((value, ctx) => {
    const date = new Date(value)
    const year = date.getUTCFullYear()
    if (!Number.isFinite(year) || year < 1 || year > 9999) {
      ctx.addIssue({
        code: 'custom',
        message: 'since must be a calendar timestamp',
      })
      return z.NEVER
    }
    const fraction = value.match(/\.\d+/)?.[0] ?? ''
    return `${date.toISOString().slice(0, 19) + fraction}Z`
  })
  .optional()
export const lifetimeSchema = z
  .object({
    keepAlive: z.number().positive().optional(),
    ttl: z.number().positive().optional(),
    idle: z.number().positive().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length === 1)
export class SandboxLifetime {
  constructor(
    private db: Db,
    private boxes: Sandboxes,
  ) {}
  async change(
    id: string,
    project: string,
    body: { keepAlive?: number; ttl?: number; idle?: number },
  ) {
    return this.boxes.exclusive(id, async () => {
      const row = await this.boxes.record(id, project)
      const update = async (
        q: import('./database.ts').Queryable,
        limits: import('./project-model.ts').ProjectLimits,
      ) => {
        const ttl = body.ttl ?? body.keepAlive
        if (ttl !== undefined) checkLimit(limits, 'maxTtl', 0, ttl)
        if (body.idle !== undefined) checkLimit(limits, 'maxIdle', 0, body.idle)
        if (
          ttl !== undefined &&
          limits.expiresAt &&
          Date.now() + ttl * SECOND_MS > Date.parse(limits.expiresAt)
        )
          throw new SandboxError(
            'forbidden',
            'Lifetime would exceed project expiry',
          )
        const spec = {
          ...row.spec,
          ...(body.ttl === undefined ? {} : { ttl: body.ttl }),
          ...(body.idle === undefined ? {} : { idle: body.idle }),
        }
        await q.execute(
          sql`UPDATE sandboxes SET spec=${jsonb(this.boxes.seal.stored({ record: 'sandbox', owner: project, id }, spec))},activity_at=now(),updated_at=now(),expires_at=CASE WHEN ${ttl ?? null}::double precision IS NULL THEN expires_at WHEN ${body.keepAlive !== undefined} THEN CASE WHEN expires_at IS NULL THEN NULL ELSE GREATEST(expires_at,now()+(${ttl ?? 0}*interval '1 second')) END ELSE now()+(${ttl ?? 0}*interval '1 second') END WHERE id=${id} AND project=${project}`,
        )
        await event(q, 'sandbox.lifetime', { workload: id })
      }
      if (this.boxes.projects) await this.boxes.projects.serial(project, update)
      else await update(this.db, {})
      return this.boxes.get(id, project)
    })
  }
  private async history(id: string, since: string, after?: string) {
    const page = await rows<{ at: string; metrics: WorkloadMetrics }>(
      this.db,
      sql`SELECT at,metrics FROM sandbox_metrics WHERE sandbox=${id}
        AND at>=${since}::timestamptz ${after ? sql`AND at>${after}::timestamptz` : sql``}
        ORDER BY at LIMIT 2000`,
    )
    // The cursor keeps Postgres's own value: an ISO string drops its microseconds.
    return page.map((point) => ({
      cursor: point.at,
      sample: { at: toDate(point.at).toISOString(), metrics: point.metrics },
    }))
  }
  async metrics(id: string, project: string, since?: string) {
    await this.boxes.record(id, project)
    if (since)
      return {
        samples: (await this.history(id, since)).map((point) => point.sample),
      }
    return this.latest(id)
  }
  private async latest(
    id: string,
    since?: string,
  ): Promise<{ at: string | null; metrics: WorkloadMetrics | null }> {
    const raw = await this.latestRow(id, since)
    return {
      at: raw.at === null ? null : toDate(raw.at).toISOString(),
      metrics: raw.metrics,
    }
  }
  private async latestRow(id: string, since?: string) {
    const row = await one<{ at: string; metrics: WorkloadMetrics }>(
      this.db,
      sql`SELECT o.observed_at AS at, o.report->'metrics' AS metrics FROM fleet_observations o JOIN fleet_placements p ON p.node_id=o.node_id AND p.workload=o.workload AND p.epoch=o.epoch WHERE p.workload=${id} AND o.report->'metrics' IS NOT NULL AND o.report->'metrics' <> 'null'::jsonb
        ${since ? sql`AND o.observed_at>=${since}::timestamptz` : sql``} ORDER BY o.observed_at DESC LIMIT 1`,
    )
    return (
      row ??
      (await one<{ at: string; metrics: WorkloadMetrics }>(
        this.db,
        sql`SELECT at,metrics FROM sandbox_metrics WHERE sandbox=${id}
          ${since ? sql`AND at>=${since}::timestamptz` : sql``} ORDER BY at DESC LIMIT 1`,
      )) ?? { at: null, metrics: null }
    )
  }
  async *watchMetrics(
    id: string,
    project: string,
    since: string | undefined,
    follow: boolean,
    ended: () => boolean,
  ) {
    let previous:
      | { at: string | null; metrics: WorkloadMetrics | null }
      | undefined
    if (since) {
      let cursor: string | undefined
      while (!ended()) {
        await this.boxes.record(id, project)
        const page = await this.history(id, since, cursor)
        for (const point of page) {
          if (ended()) return
          previous = point.sample
          yield previous
          cursor = point.cursor
        }
        if (page.length < 2000) break
      }
      if (!follow) return
    }
    while (!ended()) {
      await this.boxes.record(id, project)
      const point = await this.latest(id, since)
      if (
        (!since || point.at !== null) &&
        (!previous?.at || (point.at && point.at >= previous.at)) &&
        (!previous ||
          previous.at !== point.at ||
          JSON.stringify(previous.metrics) !== JSON.stringify(point.metrics))
      ) {
        yield point
        previous = point
      }
      if (!follow) return
      await pause(SECOND_MS)
    }
  }
}
