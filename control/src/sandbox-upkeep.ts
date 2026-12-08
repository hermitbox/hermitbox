// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The periodic sweep over every sandbox: retry stored intents still creating or failed, move
 * copies off lost or draining nodes, sample usage, end those past their TTL and sleep the idle.
 *
 * Not for one sandbox's verbs: those, and the locks they hold, stay in `sandboxes.ts`.
 */

import { sql } from 'drizzle-orm'
import { decodeHandle } from './handle.ts'
import { getNode } from './registry.ts'
import type { RuntimeHandle } from './runtime-model.ts'
import {
  openedRow,
  SandboxError,
  type Sandboxes,
  type SandboxRow,
  SESSION_LIVE_SECONDS,
} from './sandboxes.ts'
import { event, jsonb, one, rows } from './sql.ts'

export class SandboxUpkeep {
  constructor(private readonly boxes: Sandboxes) {}
  async upkeep(): Promise<void> {
    await this.boxes.db.execute(
      sql`DELETE FROM sandbox_sessions WHERE seen_at < now()-(${SESSION_LIVE_SECONDS}*interval '1 second')`,
    )
    await this.boxes.engine.upkeep()
    const pending = await rows<SandboxRow>(
      this.boxes.db,
      sql`SELECT * FROM sandboxes WHERE deleted_at IS NULL AND state IN ('creating','failed') AND (expires_at IS NULL OR expires_at > now())`,
    )
    // A row whose secrets don't open is passed over as a failed retry is, without stopping the rest.
    for (const row of pending)
      await Promise.resolve()
        .then(() =>
          this.boxes.make(row.project, openedRow(this.boxes.seal, row).spec, {
            id: row.id,
            region: row.region,
            start: row.start_requested,
            onlyNode: row.only_node ?? undefined,
          }),
        )
        .catch((error) =>
          console.error(
            'Pending sandbox retry failed',
            row.id,
            error instanceof Error ? error.name : 'error',
          ),
        )
    const placed = await rows<SandboxRow>(
      this.boxes.db,
      sql`SELECT * FROM sandboxes WHERE deleted_at IS NULL AND handle IS NOT NULL AND state NOT IN ('resting', 'creating')`,
    )
    for (const row of placed) {
      const ref = decodeHandle(row.handle as RuntimeHandle)
      const node = ref.node ? await getNode(this.boxes.db, ref.node) : null
      const storeFence = await one(
        this.boxes.db,
        sql`SELECT 1 FROM store_lease_fences WHERE workload=${row.id} AND node_id=${ref.node} AND epoch=${ref.epoch}`,
      )
      if (
        node?.lifecycle === 'lost' ||
        node?.lifecycle === 'draining' ||
        storeFence
      ) {
        await this.boxes.relocate(row.id).catch(async (error) => {
          console.error(
            'Sandbox relocation failed',
            row.id,
            error instanceof Error ? error.name : 'error',
          )
          await event(this.boxes.db, 'sandbox.relocation_failed', {
            workload: row.id,
          })
        })
      }
      const address = this.boxes.engine.nodeAddress(row.handle as RuntimeHandle)
      if (address && row.state === 'running') {
        try {
          const usage = await this.boxes.nodes.call(
            address,
            'GET',
            `/v1/workloads/${encodeURIComponent(row.id)}/stats`,
          )
          await this.boxes.db.execute(
            sql`UPDATE sandboxes SET usage = ${jsonb(usage)} WHERE id = ${row.id}`,
          )
        } catch {
          /* A missing report leaves the last sample intact. */
        }
      }
    }
    const expired = await rows<{ id: string }>(
      this.boxes.db,
      sql`SELECT id FROM sandboxes WHERE expires_at <= now() AND deleted_at IS NULL`,
    )
    for (const row of expired)
      await this.boxes
        .delete(row.id, undefined, true)
        .catch(async (error: unknown) => {
          if (error instanceof SandboxError && error.code === 'forbidden')
            await this.boxes.stop(row.id, undefined, true)
          else throw error
        })
        .catch((error) =>
          console.error(
            'TTL cleanup failed',
            row.id,
            error instanceof Error ? error.name : 'error',
          ),
        )
    const idle = await rows<{ id: string }>(
      this.boxes.db,
      sql`SELECT b.id FROM sandboxes b WHERE b.deleted_at IS NULL AND b.state = 'running' AND b.spec->>'idle' IS NOT NULL AND b.activity_at + ((b.spec->>'idle')::double precision * interval '1 second') < now() AND NOT EXISTS (SELECT 1 FROM sandbox_sessions s WHERE s.sandbox = b.id AND s.seen_at > now() - (${SESSION_LIVE_SECONDS}*interval '1 second'))`,
    )
    for (const row of idle)
      await this.boxes
        .sleepIfIdle(row.id)
        .catch((error) =>
          console.error(
            'Idle sleep failed',
            row.id,
            error instanceof Error ? error.name : 'error',
          ),
        )
  }
}
