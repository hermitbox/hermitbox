// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A create placement refuses for good leaves no sandbox and nothing retrying; one refused for room
 * is kept and its refusal names it. Each refusal names the tier, what is missing and each node's
 * reason. Real Postgres, as the other public API tests.
 *
 * Not for which node placement picks: `placement.test.ts` holds those rules.
 */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { lastingRefusal } from '../src/node-choice.ts'
import { heartbeat } from '../src/registry.ts'
import { SandboxUpkeep } from '../src/sandbox-upkeep.ts'
import { jsonb, one } from '../src/sql.ts'
import { beat, capacity, registryOptions } from './nodes.ts'
import { publicContext } from './public-context.ts'

type Context = Awaited<ReturnType<typeof publicContext>>

const count = async (c: Context, query: ReturnType<typeof sql>) =>
  Number((await one<{ n: number }>(c.db, query))?.n ?? 0)

const sandboxes = (c: Context) =>
  count(c, sql`SELECT count(*)::int AS n FROM sandboxes`)

const refusals = (c: Context) =>
  count(
    c,
    sql`SELECT count(*)::int AS n FROM fleet_events WHERE kind='placement.refused'`,
  )

test('only a refusal every node gives for what it is lasts', () => {
  const node = (refusalKind: string) => ({
    node: refusalKind,
    name: refusalKind,
    reason: refusalKind,
    refusalKind,
  })
  expect(lastingRefusal([])).toBe(false)
  expect(lastingRefusal([node('isolation'), node('guarantees')])).toBe(true)
  // A pinned request is judged by its own node alone.
  expect(lastingRefusal([node('requested_node'), node('features')])).toBe(true)
  expect(lastingRefusal([node('requested_node'), node('memory')])).toBe(false)
  expect(lastingRefusal([node('isolation'), node('health')])).toBe(false)
})

const listed = async (c: Context) =>
  ((await (await c.request('/sandboxes')).json()) as { sandboxes: unknown[] })
    .sandboxes

test('a tier no node offers is refused by name, with each node’s reason, and nothing stays', async () => {
  const c = await publicContext()
  try {
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'vm',
      image: 'alpine:3.22',
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    const body = await response.json()
    expect(body.error.code).toBe('no_room')
    // The tier wins over the guarantees a node without it can't give, and the node says why.
    expect(body.error.message).toBe(
      'No node can serve the vm tier for this request (public-node: offers container, not vm)',
    )
    expect(await sandboxes(c)).toBe(0)
    expect(await listed(c)).toEqual([])
    const refused = await refusals(c)
    await new SandboxUpkeep(c.boxes).upkeep()
    await new SandboxUpkeep(c.boxes).upkeep()
    expect(await refusals(c)).toBe(refused)
  } finally {
    await c.close()
  }
})

test('a tier a node reports off is refused with why and what turns it on', async () => {
  const c = await publicContext()
  try {
    await heartbeat(
      c.db,
      registryOptions(),
      c.node.id,
      c.node.sha,
      beat(c.node, 'public', 1000, c.nodes.reports(c.node.id), {
        tiersOff: {
          vm: {
            reason: 'VM requires working /dev/kvm: absent',
            action: 'Run Hermitbox on a host with KVM',
          },
        },
      }),
    )
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'vm',
      image: 'alpine:3.22',
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect((await response.json()).error.message).toBe(
      'No node can serve the vm tier for this request (public-node: offers ' +
        'container, not vm. The vm tier is off: VM requires working ' +
        '/dev/kvm: absent. Run Hermitbox on a host with KVM)',
    )
    expect(await sandboxes(c)).toBe(0)
  } finally {
    await c.close()
  }
})

test('a template whose tier no node serves is refused naming that tier', async () => {
  const c = await publicContext()
  try {
    await heartbeat(
      c.db,
      registryOptions(),
      c.node.id,
      c.node.sha,
      beat(c.node, 'public', 1000, c.nodes.reports(c.node.id), {
        tiersOff: {
          vm: {
            reason: 'VM requires working /dev/kvm: absent',
            action: 'Run Hermitbox on a host with KVM',
          },
        },
      }),
    )
    const made = await c.request('/templates', 'POST', {
      name: 'needs-a-vm',
      spec: { isolation: 'vm', image: 'alpine:3.22' },
    })
    const template = (await made.json()) as { id: string }
    const response = await c.request('/sandboxes', 'POST', {
      template: template.id,
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect((await response.json()).error.message).toBe(
      'No node can serve the vm tier this template needs (public-node: ' +
        'offers container, not vm. The vm tier is off: VM requires working ' +
        '/dev/kvm: absent. Run Hermitbox on a host with KVM)',
    )
  } finally {
    await c.close()
  }
})

// A request that leaves the tier open is refused while its tier is chosen, before any record.
test('missing guarantees are named with the tier and the node’s reason, and nothing stays', async () => {
  const c = await publicContext()
  try {
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'container',
      image: 'alpine:3.22',
      name: 'kept-name',
      require: ['own-kernel'],
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect((await response.json()).error.message).toBe(
      'No node provides required guarantees on the container tier: own-kernel (public-node: lacks required guarantees: own-kernel)',
    )
    expect(await listed(c)).toEqual([])
    // The refused create held no name: the next one takes it.
    const named = await c.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
      name: 'kept-name',
    })
    expect(named.status).toBe(StatusCodes.CREATED)
    expect(await listed(c)).toHaveLength(1)
  } finally {
    await c.close()
  }
})

test('a repeat with the same Idempotency-Key after a refusal starts afresh with the same id', async () => {
  const features: string[] = []
  const c = await publicContext(undefined, features)
  try {
    const body = {
      isolation: 'container',
      image: 'alpine:3.22',
      require: ['own-kernel'],
    }
    for (const _ of [1, 2]) {
      const refused = await c.request('/sandboxes', 'POST', body, 'retry-key')
      expect(refused.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
      expect(await sandboxes(c)).toBe(0)
    }
    features.push('tier-container:own-kernel')
    await c.report()
    await c.boxes.engine.refreshRegistry()
    const made = await c.request('/sandboxes', 'POST', body, 'retry-key')
    expect(made.status).toBe(StatusCodes.CREATED)
    const { id } = (await made.json()) as { id: string }
    const again = await c.request('/sandboxes', 'POST', body, 'retry-key')
    expect(again.status).toBe(StatusCodes.CREATED)
    expect(((await again.json()) as { id: string }).id).toBe(id)
    expect(await sandboxes(c)).toBe(1)
    expect(
      await count(
        c,
        sql`SELECT count(*)::int AS n FROM fleet_events WHERE workload=${id} AND kind='placement.refused'`,
      ),
    ).toBe(2)
  } finally {
    await c.close()
  }
})

test('a create refused only for room is kept for upkeep to place, and its caller told its id', async () => {
  const c = await publicContext()
  try {
    await c.db.execute(
      sql`UPDATE fleet_nodes SET last_heartbeat_at=now(), capacity=${JSON.stringify(capacity({ allocatableMemoryMb: 256 }))}::jsonb`,
    )
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'container',
      image: 'alpine:3.22',
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    const { error } = (await response.json()) as {
      error: { message: string; details?: { sandbox?: string } }
    }
    expect(error.message).toStartWith(
      'No node can serve the container tier for this request (public-node: memory:',
    )
    const kept = await one<{ id: string }>(
      c.db,
      sql`SELECT id FROM sandboxes WHERE state='failed'`,
    )
    expect(kept).toBeDefined()
    const id = kept?.id as string
    // Upkeep starts it once a node has room, so its caller can find it, wait for it or stop it.
    expect(error.details?.sandbox).toBe(id)
    expect(error.message).toEndWith(
      '. The sandbox is kept and starts once a node has room; delete it to cancel',
    )
    const deleted = await c.request(`/sandboxes/${id}`, 'DELETE')
    expect(deleted.ok).toBe(true)
    expect(await listed(c)).toEqual([])
  } finally {
    await c.close()
  }
})

test('upkeep removes a refused record an earlier release left failed instead of retrying it', async () => {
  const c = await publicContext()
  try {
    const id = crypto.randomUUID()
    const spec = {
      isolation: 'vm',
      image: 'alpine:3.22',
      resources: { memoryMb: 512 },
      storage: { mountPath: '/data', sizeGb: 1 },
      ports: [],
      secrets: {},
    }
    await c.db.execute(
      sql`INSERT INTO sandboxes (id, project, spec, region, state) VALUES (${id}, 'default', ${jsonb(c.boxes.seal.stored({ record: 'sandbox', owner: 'default', id }, spec))}, 'default', 'failed')`,
    )
    await new SandboxUpkeep(c.boxes).upkeep()
    expect(await sandboxes(c)).toBe(0)
    const refused = await refusals(c)
    expect(refused).toBe(1)
    await new SandboxUpkeep(c.boxes).upkeep()
    expect(await refusals(c)).toBe(refused)
  } finally {
    await c.close()
  }
})

// The server preset requires a private network of every sandbox. A process sandbox with network
// none gets one where the node gives process sandboxes their own namespaces, and every check on
// the way (placement, then the node's features before the spec is sent) agrees.
test('a process sandbox with network none is created where private-network is required', async () => {
  const c = await publicContext(undefined, [
    'tier-process',
    'tier-process:private-pids',
    'tier-process:agent',
    'tier-process:network-policy',
    'network-policy',
  ])
  try {
    const made = await c.request('/sandboxes', 'POST', {
      isolation: 'process',
      network: 'none',
      require: ['private-network'],
    })
    expect(made.status).toBe(StatusCodes.CREATED)
    // With a network, the same request is refused for what the node is, and nothing stays.
    const refused = await c.request('/sandboxes', 'POST', {
      isolation: 'process',
      require: ['private-network'],
    })
    expect(refused.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect(await listed(c)).toHaveLength(1)
  } finally {
    await c.close()
  }
})
