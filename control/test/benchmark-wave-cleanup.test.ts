// SPDX-License-Identifier: AGPL-3.0-only
/** A capacity refusal leaves a control record that upkeep can start later. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { Hermitbox } from '../../sdk/typescript/src/index.ts'
import { concurrentAttempt } from '../bench/tiers/concurrent.ts'
import { creation } from '../bench/tiers/operations.ts'
import { SandboxUpkeep } from '../src/sandbox-upkeep.ts'
import { capacity, hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

test.skipIf(!hasDatabase)(
  'refused creates cannot outlive their benchmark wave',
  async () => {
    const c = await publicContext()
    try {
      const sdk = new Hermitbox({
        url: 'http://control.test',
        key: c.credential.key,
        fetch: (async (input, init) =>
          c.app.request(new Request(input, init))) as typeof fetch,
      })
      const room = capacity({ allocatableMemoryMb: 2 * 512, cpus: 32 })
      await c.db.execute(
        sql`UPDATE fleet_nodes SET last_heartbeat_at=now(), capacity=${JSON.stringify(room)}::jsonb`,
      )
      const labels = { suite: 'capacity' }
      const request = { ...creation('container'), labels }
      const unrelated = await sdk.sandbox(request)
      await concurrentAttempt(
        {
          sdk,
          memory: async () => (await sdk.sandboxes({ labels })).length * 1000,
        },
        'container',
        1,
        (wave) => {
          expect(wave).toMatchObject({
            requested: 3,
            running: 1,
            refused: 2,
            baselinePssBytes: 1000,
            contextPssBytes: 4000,
          })
        },
        3,
        request,
      )
      await new SandboxUpkeep(c.boxes).upkeep()
      const remaining = await sdk.sandboxes()
      expect(remaining.map((box) => box.id)).toEqual([unrelated.id])
      expect(remaining[0]?.state).toBe('running')
    } finally {
      await c.close()
    }
  },
)
