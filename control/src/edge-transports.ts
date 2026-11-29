// SPDX-License-Identifier: AGPL-3.0-only
/** Select SSH transports advertised by live edges and supported by the sandbox agent. */
import { sql } from 'drizzle-orm'
import type { Db } from './database.ts'
import { SECOND_MS } from './durations.ts'
import {
  HTTP_ONLY_FEATURE,
  SSH_TCP_FEATURE,
  SSH_WEBSOCKET_FEATURE,
} from './edge-headers.ts'
import { EDGE_SEEN_MS } from './edge-routed.ts'
import { one } from './sql.ts'

export async function sshTransport(
  db: Db,
  agentSupportsSocket: boolean,
  sandbox?: string,
) {
  const applied =
    sandbox === undefined
      ? sql``
      : sql`AND held >= (SELECT route_listed_version FROM sandboxes WHERE id=${sandbox})`
  const live = await one<{ websocket: boolean; raw: boolean }>(
    db,
    sql`SELECT bool_or(features ? ${SSH_WEBSOCKET_FEATURE}) AS websocket,
          bool_or(features ? ${SSH_TCP_FEATURE} AND NOT(features ? ${HTTP_ONLY_FEATURE})) AS raw
        FROM edges WHERE seen_at>clock_timestamp()-(${EDGE_SEEN_MS / SECOND_MS}*interval '1 second') ${applied}`,
  )
  const websocket = agentSupportsSocket && live?.websocket === true
  if (live?.raw) return { transport: 'tcp' as const, websocket }
  if (websocket) return { transport: 'websocket' as const, websocket }
}
