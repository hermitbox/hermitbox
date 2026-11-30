// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Reads recorded fleet events for the project-scoped sandbox API. */
import { sql } from 'drizzle-orm'
import type { Db } from './database.ts'
import { rows, toDate } from './sql.ts'

export async function events(
  db: Db,
  sandbox: string,
  since?: string,
  after?: string,
) {
  const page = await rows<{
    id: string | number
    at: string | Date
    kind: string
    epoch: string | number | null
    data: unknown
  }>(
    db,
    sql`
  SELECT id, at, kind, epoch, data FROM fleet_events WHERE workload = ${sandbox}
  ${since ? sql`AND at > ${since}::timestamptz` : sql``} ${after ? sql`AND id > ${after}::bigint` : sql``} ORDER BY id LIMIT 1000`,
  )
  return page.map((row) => ({ ...row, at: toDate(row.at).toISOString() }))
}

const refusalClasses = new Set([
  'excluded',
  'requested_node',
  'lifecycle',
  'quarantine',
  'health',
  'region',
  'guarantees',
  'isolation',
  'cpu',
  'features',
  'memory',
  'disk',
  'ports',
])

/** Public explanations contain recorded causes and bounded scheduler classes. The raw diagnostics
 * also contain fleet host identities and are not needed to explain a sandbox's lifecycle. */
export async function explanations(db: Db, sandbox: string) {
  const recent = await rows<{
    at: string
    kind: string
    data: {
      source?: string
      why?: string
      considered?: { refusalKind?: string }[]
    }
  }>(
    db,
    sql`SELECT at, kind, data FROM fleet_events WHERE workload=${sandbox}
      AND kind IN ('sandbox.sleep_requested','sandbox.idle_slept','sandbox.woken','placement.refused',
      'placement.restored','placement.rehomed','placement.moved_for_room','sandbox.restarted')
      ORDER BY at DESC, id DESC LIMIT 100`,
  )
  return recent.map(({ at, kind, data }) => {
    const explain = (reason: string, message: string) => ({
      at: toDate(at).toISOString(),
      reason,
      message,
    })
    switch (kind) {
      case 'sandbox.sleep_requested':
        return explain('sleep_request', 'A request put the sandbox to sleep.')
      case 'sandbox.idle_slept':
        return explain(
          'idle_timeout',
          'The sandbox slept after its idle timeout elapsed.',
        )
      case 'sandbox.woken':
        if (data.source === 'edge')
          return explain(
            'edge_request',
            'An incoming connection woke the sandbox.',
          )
        if (data.source === 'request')
          return explain(
            'wake_request',
            'A start or wake request woke the sandbox.',
          )
        return explain(
          'wake',
          'The sandbox woke. The recorded event does not identify its trigger.',
        )
      case 'placement.refused': {
        const refusals = [
          ...new Set(
            (data.considered ?? [])
              .map((c) => c.refusalKind)
              .filter(
                (c): c is string => c !== undefined && refusalClasses.has(c),
              ),
          ),
        ]
        return {
          ...explain(
            'placement_refused',
            refusals.length
              ? `The scheduler refused placement (${refusals.join(', ')}).`
              : 'The scheduler recorded a placement refusal.',
          ),
          refusals,
        }
      }
      case 'placement.restored':
        return explain(
          'placement_restored',
          'The sandbox data was restored from an archive.',
        )
      case 'placement.moved_for_room':
        return explain(
          'capacity_move',
          'The original host could not start this sandbox with the available capacity.',
        )
      case 'placement.rehomed':
        if (data.why === 'recover')
          return explain(
            'host_recovery',
            'The controller selected another host to recover this sandbox.',
          )
        return explain(
          'new_placement',
          'The controller assigned the sandbox to another host.',
        )
      default:
        if (data.why === 'spec_changed')
          return explain(
            'spec_changed',
            'The host restarted the sandbox to apply a changed specification.',
          )
        return data.why === 'resume_failed'
          ? explain(
              'resume_failed',
              'The host booted the sandbox because it could not resume its saved memory.',
            )
          : explain(
              'missing_copy',
              'The runtime needed a fresh copy before it could start the sandbox.',
            )
    }
  })
}
