// SPDX-License-Identifier: AGPL-3.0-only

/** Aggregate scheduler outcomes and current durable queue/lease records. A store lease attached
 * to a placement is an intent recorded by control, not a claim about the remote clock or guest. */
import { Counter, Gauge, type Registry } from '@prometheus-io/client'
import { sql } from 'drizzle-orm'
import type { Db } from './database.ts'
import { SECOND_MS } from './durations.ts'
import type { Decision } from './placement.ts'
import { one } from './sql.ts'

const uploadStates = ['local', 'uploading', 'failed'] as const
const leaseStates = ['attached', 'fenced'] as const

type FleetState = Record<
  (typeof uploadStates)[number] | (typeof leaseStates)[number],
  number
>

export class FleetMetrics {
  readonly #decisions: Counter<'outcome'>
  readonly #refusals: Counter<'reason'>
  readonly #uploads: Gauge<'state'>
  readonly #leases: Gauge<'state'>
  readonly #available: Gauge
  #reading?: Promise<FleetState | null>
  constructor(
    registry: Registry,
    private db: Db,
  ) {
    const registers = [registry]
    this.#decisions = new Counter({
      registers,
      name: 'hermitbox_control_scheduler_decisions_total',
      help: 'Placement evaluations including capacity checks.',
      labelNames: ['outcome'],
    })
    this.#refusals = new Counter({
      registers,
      name: 'hermitbox_control_scheduler_refusals_total',
      help: 'Refused evaluations by distinct limiting reason; one evaluation can have multiple reasons.',
      labelNames: ['reason'],
    })
    this.#uploads = new Gauge({
      registers,
      name: 'hermitbox_control_archive_upload_queue',
      help: 'Archive copies waiting for upload, uploading or requiring retry.',
      labelNames: ['state'],
    })
    this.#leases = new Gauge({
      registers,
      name: 'hermitbox_control_store_leases',
      help: 'Store lease ledger entries for current placements, by presence of a matching fence.',
      labelNames: ['state'],
    })
    this.#available = new Gauge({
      registers,
      name: 'hermitbox_control_fleet_metrics_available',
      help: 'One if the current queue and store lease gauges could be read for this scrape.',
    })
  }

  selection(decision: Decision) {
    this.#decisions.inc({ outcome: decision.node ? 'selected' : 'refused' })
    if (decision.node) return
    const reasons = new Set(
      decision.considered.map((candidate) => candidate.refusalKind ?? 'other'),
    )
    if (!reasons.size) reasons.add('no_nodes')
    for (const reason of reasons) this.#refusals.inc({ reason })
  }

  async collect() {
    // Permit a single outstanding query even if scrapers overlap while the pool is saturated.
    this.#reading ??= this.#refresh()
      .catch((error) => {
        console.error(
          'Fleet metrics refresh failed',
          error instanceof Error ? error.name : 'error',
        )
        return null
      })
      .finally(() => {
        this.#reading = undefined
      })
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const state = await Promise.race([
        this.#reading,
        new Promise<null>((resolve) => {
          timeout = setTimeout(() => resolve(null), 2 * SECOND_MS)
        }),
      ])
      this.#available.set(Number(state !== null))
      if (state) {
        for (const status of uploadStates)
          this.#uploads.set({ state: status }, state[status])
        for (const status of leaseStates)
          this.#leases.set({ state: status }, state[status])
      } else {
        this.#uploads.reset()
        this.#leases.reset()
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  #refresh() {
    return one<FleetState>(
      this.db,
      sql`
      SELECT * FROM
      (SELECT count(*) FILTER (WHERE status='local')::float8 AS local,
              count(*) FILTER (WHERE status='uploading')::float8 AS uploading,
              count(*) FILTER (WHERE status='failed')::float8 AS failed
         FROM fleet_archives WHERE status IN ('local','uploading','failed')) uploads
      CROSS JOIN
      (SELECT count(*) FILTER (WHERE f.workload IS NULL)::float8 AS attached,
              count(*) FILTER (WHERE f.workload IS NOT NULL)::float8 AS fenced
         FROM store_lease_placements l
         JOIN fleet_placements p ON p.workload=l.workload AND p.epoch=l.epoch AND p.node_id=l.node_id
         LEFT JOIN store_lease_fences f ON f.workload=l.workload AND f.epoch=l.epoch
           AND f.node_id=l.node_id AND f.generation=l.generation
         WHERE p.state IN ('placing','placed','displaced')) leases`,
    )
  }
}
