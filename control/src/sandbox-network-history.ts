// SPDX-License-Identifier: AGPL-3.0-only
/** Retained hostname-gateway observations from the node holding this sandbox's placement. */
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Queryable } from './database.ts'
import { jsonb, rows, textArray } from './sql.ts'
import type { WorkloadReport } from './wire.ts'

const service = z.enum(['dns', 'http', 'tls'])
const outcome = z.enum(['reached', 'denied'])
const host = z
  .string()
  .max(253)
  .regex(/^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*$/)
const destination = z.object({ host, service, outcome })
const incoming = z.object({
  truncated: z.boolean(),
  destinations: z
    .array(
      destination.extend({
        lastSeenMs: z.number().int().min(0).max(253402300799999),
      }),
    )
    .max(64),
})
export const networkHistorySchema = z.object({
  coverage: z.enum(['unavailable', 'hostname-gateway']),
  truncated: z.boolean(),
  destinations: z.array(destination.extend({ lastSeen: z.iso.datetime() })),
})

/** Executed under the heartbeat's node lock. A snapshot can recur across many heartbeats. */
export async function recordNetworkHistory(
  db: Queryable,
  node: string,
  copies: WorkloadReport[],
) {
  const observations = copies.flatMap((copy) => {
    if (
      !copy.hostnameGateway ||
      copy.epoch === null ||
      copy.supersededBy !== null
    )
      return []
    const parsed = incoming.safeParse(copy.hostnameGateway)
    return parsed.success
      ? [{ id: copy.id, epoch: copy.epoch, ...parsed.data }]
      : []
  })
  if (!observations.length) return
  const owned = await rows<{ workload: string; epoch: string }>(
    db,
    sql`SELECT p.workload,p.epoch
    FROM fleet_placements p JOIN sandboxes s ON s.id = p.workload
    WHERE p.node_id = ${node} AND p.workload = ANY(${textArray(observations.map((o) => o.id))})
    ORDER BY p.workload FOR SHARE OF p,s`,
  )
  const epochs = new Map(owned.map((row) => [row.workload, Number(row.epoch)]))
  const accepted = observations.filter((o) => epochs.get(o.id) === o.epoch)
  if (!accepted.length) return
  const source = sql`jsonb_array_elements(${jsonb(accepted)}) r`

  // Lock each marker in workload order, including unchanged rows. This keeps the per-sandbox
  // cap stable when a new placement starts reporting while the old node's transaction finishes.
  await db.execute(sql`INSERT INTO sandbox_gateway_observations AS old (sandbox,truncated)
    SELECT r->>'id', bool_or((r->>'truncated')::boolean) FROM ${source} GROUP BY r->>'id' ORDER BY r->>'id'
    ON CONFLICT (sandbox) DO UPDATE SET truncated = true WHERE EXCLUDED.truncated AND NOT old.truncated`)
  const changed = await rows<{ sandbox: string }>(
    db,
    sql`INSERT INTO sandbox_gateway_destinations AS old
    (sandbox,host,service,outcome,last_seen_ms)
    SELECT r->>'id',d->>'host',d->>'service',d->>'outcome',max((d->>'lastSeenMs')::bigint)
    FROM ${source} CROSS JOIN LATERAL jsonb_array_elements(r->'destinations') d
    GROUP BY r->>'id',d->>'host',d->>'service',d->>'outcome'
    ON CONFLICT (sandbox,host,service,outcome) DO UPDATE SET last_seen_ms = EXCLUDED.last_seen_ms
    WHERE EXCLUDED.last_seen_ms > old.last_seen_ms RETURNING sandbox`,
  )
  if (!changed.length) return
  const sandboxes = [...new Set(changed.map((row) => row.sandbox))]
  await db.execute(sql`WITH ranked AS (
    SELECT sandbox,host,service,outcome,
      row_number() OVER (PARTITION BY sandbox ORDER BY last_seen_ms DESC,host,service,outcome) AS n
    FROM sandbox_gateway_destinations WHERE sandbox = ANY(${textArray(sandboxes)})
  ), removed AS (
    DELETE FROM sandbox_gateway_destinations d USING ranked r
    WHERE (d.sandbox,d.host,d.service,d.outcome)=(r.sandbox,r.host,r.service,r.outcome) AND r.n > 128
    RETURNING d.sandbox
  ) UPDATE sandbox_gateway_observations SET truncated=true
    WHERE NOT truncated AND sandbox IN (SELECT sandbox FROM removed)`)
}

/** The caller first verifies project ownership. Read all rows in one PostgreSQL snapshot. */
export async function networkHistory(
  db: Queryable,
  id: string,
): Promise<z.infer<typeof networkHistorySchema>> {
  const observed = await rows<{
    truncated: boolean
    host: string | null
    service: z.infer<typeof service>
    outcome: z.infer<typeof outcome>
    last_seen_ms: string
  }>(
    db,
    sql`SELECT o.truncated, d.host,d.service,d.outcome,d.last_seen_ms
    FROM sandbox_gateway_observations o LEFT JOIN sandbox_gateway_destinations d USING(sandbox)
    WHERE o.sandbox = ${id} ORDER BY d.last_seen_ms DESC,d.host,d.service,d.outcome`,
  )
  return {
    coverage: observed.length ? 'hostname-gateway' : 'unavailable',
    truncated: observed[0]?.truncated ?? false,
    destinations: observed.flatMap((row) =>
      row.host === null
        ? []
        : [
            {
              host: row.host,
              service: row.service,
              outcome: row.outcome,
              lastSeen: new Date(Number(row.last_seen_ms)).toISOString(),
            },
          ],
    ),
  }
}
