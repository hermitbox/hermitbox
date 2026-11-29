// SPDX-License-Identifier: AGPL-3.0-only
/** A project uses the snapshot its chosen region prepared, including on the first request there. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { decodeHandle } from '../src/handle.ts'
import { heartbeat } from '../src/registry.ts'
import { RuntimeFull } from '../src/runtime-model.ts'
import { SandboxUpkeep } from '../src/sandbox-upkeep.ts'
import { beat, enrollNode, registryOptions, testCa } from './nodes.ts'
import { publicContext } from './public-context.ts'

async function addNode(
  c: Awaited<ReturnType<typeof publicContext>>,
  region: string,
) {
  const current = await c.db.execute<{ features: string[] }>(
    sql`SELECT features FROM fleet_nodes`,
  )
  const node = await enrollNode(c.db, await testCa(), 'sibling', {
    region,
    apiAddress: '10.0.0.2:7443',
  })
  await heartbeat(
    c.db,
    registryOptions(),
    node.id,
    node.sha,
    beat(node, 'sibling', 1, [], { features: current.rows[0].features }),
  )
  await c.boxes.engine.refreshRegistry()
  return node
}

test.each([true, false])(
  'a project uses the region’s own copy (already prepared: %s)',
  async (warm) => {
    const c = await publicContext(
      undefined,
      ['workload-options', 'local-forks'],
      undefined,
      { nearby: 'east' },
    )
    try {
      const fork = async (region: string) => {
        const response = await c.request('/sandboxes', 'POST', {
          template: 'nextjs',
          region,
        })
        expect(response.status, await response.clone().text()).toBe(
          StatusCodes.CREATED,
        )
        return c.boxes.record((await response.json()).id, 'default')
      }
      const first = await fork('default')
      const east = await addNode(c, 'east')
      if (warm) await c.model.warmTemplates()
      const second = await fork('nearby')
      const copies = await c.db.execute<{ node: string; snapshot: string }>(
        sql`SELECT snapshot FROM template_copies WHERE node=${east.id} AND snapshot IS NOT NULL`,
      )
      expect(copies.rows).toHaveLength(1)
      expect(second.source_snapshot).not.toBe(first.source_snapshot)
      expect(second.source_snapshot).toBe(copies.rows[0].snapshot)
      expect((await fork('east')).source_snapshot).toBe(second.source_snapshot)
      expect((await fork('default')).source_snapshot).toBe(
        first.source_snapshot,
      )
    } finally {
      await c.close()
    }
  },
  30000,
)

test('a project uses the warm snapshot on the same-region node that satisfies its guarantees', async () => {
  const features = [
    'workload-options',
    'multi-tier',
    'tier-container',
    'local-forks',
  ]
  const c = await publicContext(undefined, features)
  try {
    await addNode(c, 'default')
    expect(
      (await c.request('/sandboxes', 'POST', { template: 'nextjs' })).status,
    ).toBe(StatusCodes.CREATED)
    await c.model.warmTemplates()
    const copies = await c.db.execute<{ node: string; snapshot: string }>(
      sql`SELECT node,snapshot FROM template_copies ORDER BY node`,
    )
    expect(copies.rows).toHaveLength(2)
    const target = copies.rows[1]
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features = features || '["tier-container:cpu-limit"]'::jsonb WHERE id=${target.node}`,
    )
    await c.boxes.engine.refreshRegistry()
    const result = await c.request('/sandboxes', 'POST', {
      template: 'nextjs',
      require: ['cpu-limit'],
    })
    expect(result.status, await result.clone().text()).toBe(StatusCodes.CREATED)
    const row = await c.boxes.record((await result.json()).id, 'default')
    expect(row.source_snapshot).toBe(target.snapshot)
  } finally {
    await c.close()
  }
}, 30000)

test('losing the selected stack node during a fork cannot restore its prepared files on a different host', async () => {
  const c = await publicContext(undefined, ['workload-options', 'local-forks'])
  try {
    await addNode(c, 'default')
    expect(
      (await c.request('/sandboxes', 'POST', { template: 'nextjs' })).status,
    ).toBe(StatusCodes.CREATED)
    await c.model.warmTemplates()
    const copies = await c.db.execute<{ node: string }>(
      sql`SELECT node FROM template_copies WHERE snapshot IS NOT NULL ORDER BY node`,
    )
    expect(copies.rows).toHaveLength(2)
    const restore = c.boxes.engine.restore.bind(c.boxes.engine)
    c.boxes.engine.restore = async (...args) => {
      await c.db.execute(
        sql`UPDATE fleet_nodes SET lifecycle='draining' WHERE id=${copies.rows[0].node}`,
      )
      await c.boxes.engine.refreshRegistry()
      return restore(...args)
    }
    const response = await c.request('/sandboxes', 'POST', {
      template: 'nextjs',
    })
    expect(response.status, await response.clone().text()).toBe(
      StatusCodes.SERVICE_UNAVAILABLE,
    )
    expect((await response.json()).error.code).toBe('no_room')
  } finally {
    await c.close()
  }
}, 30000)

test('a stack fork that failed for room is retried by upkeep on the node its copy was prepared on', async () => {
  const c = await publicContext(undefined, ['workload-options', 'local-forks'])
  try {
    await addNode(c, 'default')
    expect(
      (await c.request('/sandboxes', 'POST', { template: 'nextjs' })).status,
    ).toBe(StatusCodes.CREATED)
    await c.model.warmTemplates()
    const copies = await c.db.execute<{ node: string; snapshot: string }>(
      sql`SELECT node,snapshot FROM template_copies WHERE snapshot IS NOT NULL ORDER BY node`,
    )
    expect(copies.rows).toHaveLength(2)
    const restore = c.boxes.engine.restore.bind(c.boxes.engine)
    let drained: string | undefined
    c.boxes.engine.restore = async (...args) => {
      // The copy's node leaves service once the fork has chosen it, and stays out for the first upkeep.
      if (!drained) {
        drained = copies.rows[0].node
        await c.db.execute(
          sql`UPDATE fleet_nodes SET lifecycle='draining' WHERE id=${drained}`,
        )
        await c.boxes.engine.refreshRegistry()
      }
      return restore(...args)
    }
    const response = await c.request('/sandboxes', 'POST', {
      template: 'nextjs',
    })
    expect(response.status, await response.clone().text()).toBe(
      StatusCodes.SERVICE_UNAVAILABLE,
    )
    const failed = await c.db.execute<{
      id: string
      source_snapshot: string
      only_node: string
    }>(
      sql`SELECT id,source_snapshot,only_node FROM sandboxes WHERE state='failed' AND NOT internal`,
    )
    expect(failed.rows).toHaveLength(1)
    const fork = failed.rows[0]
    expect(fork.source_snapshot).toBe(copies.rows[0].snapshot)
    expect(fork.only_node).toBe(copies.rows[0].node)
    const placedOn = async () => {
      const row = await c.boxes.record(fork.id, 'default')
      return {
        state: row.state,
        node: row.handle ? decodeHandle(row.handle).node : undefined,
      }
    }
    await new SandboxUpkeep(c.boxes).upkeep()
    const refused = await placedOn()
    expect(refused.state).toBe('failed')
    expect(refused.node).not.toBe(copies.rows[1].node)
    await c.db.execute(
      sql`UPDATE fleet_nodes SET lifecycle='active' WHERE id=${copies.rows[0].node}`,
    )
    await c.boxes.engine.refreshRegistry()
    await new SandboxUpkeep(c.boxes).upkeep()
    expect(await placedOn()).toEqual({
      state: 'running',
      node: copies.rows[0].node,
    })
  } finally {
    await c.close()
  }
}, 30000)

test('a rested stack fork wakes and moves only on the node its copy was prepared on', async () => {
  const c = await publicContext(undefined, ['workload-options', 'local-forks'])
  try {
    const sibling = await addNode(c, 'default')
    expect(
      (await c.request('/sandboxes', 'POST', { template: 'nextjs' })).status,
    ).toBe(StatusCodes.CREATED)
    await c.model.warmTemplates()
    const response = await c.request('/sandboxes', 'POST', {
      template: 'nextjs',
    })
    expect(response.status, await response.clone().text()).toBe(
      StatusCodes.CREATED,
    )
    const id = (await response.json()).id as string
    const pinned = (await c.boxes.record(id, 'default')).only_node as string
    expect([c.node.id, sibling.id]).toContain(pinned)
    const lifecycle = async (node: string, value: 'active' | 'draining') => {
      await c.db.execute(
        sql`UPDATE fleet_nodes SET lifecycle=${value} WHERE id=${node}`,
      )
      await c.boxes.engine.refreshRegistry()
    }
    const placedOn = async () => {
      const row = await c.boxes.record(id, 'default')
      return {
        state: row.state,
        node: row.handle ? decodeHandle(row.handle).node : undefined,
      }
    }
    expect((await c.boxes.rest(id, 'default')).state).toBe('resting')
    // The other node has room; the pinned one can't take it, so the wake is refused, not moved.
    await lifecycle(pinned, 'draining')
    const refused = c.boxes.wake(id, 'default')
    await expect(refused).rejects.toBeInstanceOf(RuntimeFull)
    await expect(refused).rejects.toThrow('not the node asked for')
    expect((await placedOn()).state).toBe('resting')
    await lifecycle(pinned, 'active')
    expect((await c.boxes.wake(id, 'default')).tier).toBe('restored')
    expect(await placedOn()).toEqual({ state: 'running', node: pinned })
    // Draining its node doesn't move it to the other one either: the relocation is refused.
    await lifecycle(pinned, 'draining')
    await expect(c.boxes.relocate(id)).rejects.toThrow(`kept to node ${pinned}`)
    await new SandboxUpkeep(c.boxes).upkeep()
    expect(await placedOn()).toEqual({ state: 'running', node: pinned })
    const failed = await c.db.execute(
      sql`SELECT 1 FROM fleet_events WHERE kind='sandbox.relocation_failed' AND workload=${id}`,
    )
    expect(failed.rows).toHaveLength(1)
  } finally {
    await c.close()
  }
}, 30000)
