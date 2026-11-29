// SPDX-License-Identifier: AGPL-3.0-only
/** The SDK forks a VM snapshot through control and PostgreSQL. VM runtime tests cover the memory restore. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { Hermitbox } from '../../sdk/typescript/src/index.ts'
import type { ProjectAdmission } from '../src/project-admission.ts'
import { Projects } from '../src/projects.ts'
import { publicContext } from './public-context.ts'

test('VM snapshot forks inherit the agent and spare ports unless explicitly overridden', async () => {
  const c = await publicContext()
  try {
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features = features || '["tier-vm", "tier-vm:agent", "tier-vm:cpu-limit"]'::jsonb`,
    )
    await c.boxes.engine.refreshRegistry()
    const sdk = new Hermitbox({
      url: 'http://control.test',
      key: c.credential.key,
      fetch: ((input, init) =>
        c.app.request(new Request(input, init))) as typeof fetch,
    })
    const parent = await sdk.sandbox({
      isolation: 'vm',
      image: 'alpine:3.22',
      resources: { memoryMb: 256, cpuMillis: 1000 },
      sparePorts: 0,
    })
    const stored = async (id: string) => {
      const { agent, sparePorts, entrypoint } = (
        await c.boxes.record(id, 'default')
      ).spec
      return { agent, sparePorts, entrypoint }
    }
    const source = await stored(parent.id)
    expect(source).toMatchObject({ sparePorts: 0, agent: { keepAlive: true } })
    const snapshot = await parent.snapshot()
    const child = await snapshot.fork()
    expect(await stored(child.id)).toEqual(source)
    await child.delete()
    // A template resolves to the same snapshot, so its fork inherits the same settings.
    const registered = await c.app.request(
      new Request('http://control.test/v1/templates/vm-fork/versions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${c.credential.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ snapshot: snapshot.id }),
      }),
    )
    expect(registered.status).toBe(StatusCodes.CREATED)
    const templated = await sdk.sandbox({ template: 'vm-fork' })
    expect(await stored(templated.id)).toEqual(source)
    await templated.delete()
    const changed = await snapshot.fork({
      sparePorts: 1,
      entrypoint: ['/bin/sh'],
    })
    expect(await stored(changed.id)).toMatchObject({
      sparePorts: 1,
      entrypoint: ['/bin/sh'],
      agent: { keepAlive: false },
    })
    const changedSnapshot = await changed.snapshot()
    const projects = new Projects(c.boxes.projects as ProjectAdmission, c.boxes)
    await projects.set('default', { maxEgressPorts: 1 })
    await expect(changedSnapshot.fork()).rejects.toMatchObject({
      code: 'limit_exceeded',
      details: { name: 'maxEgressPorts' },
    })
  } finally {
    await c.close()
  }
})
