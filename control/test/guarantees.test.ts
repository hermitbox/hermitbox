// SPDX-License-Identifier: AGPL-3.0-only
/** Required enforcement survives normalization and refuses placement without a compute call. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import contract from '../../openapi/node-writes.openapi.json'
import {
  GUARANTEES,
  guarantees,
  workloadGuarantees,
} from '../src/guarantees.ts'
import { runtimeSpec } from '../src/sandboxes.ts'
import { publicContext } from './public-context.ts'

test('unannounced guarantees are false and requested names survive runtime translation', () => {
  const result = guarantees([
    'default-tier-container',
    'tier-container',
    'tier-container:memory-limit',
    'unrelated',
  ])
  for (const name of GUARANTEES)
    expect(result[name]).toBe(name === 'memory-limit')
  expect(
    runtimeSpec({
      isolation: 'container',
      image: 'alpine:3.22',
      resources: { memoryMb: 512 },
      storage: { mountPath: '/data', sizeGb: 1 },
      require: ['own-kernel'],
    }).require,
  ).toEqual(['own-kernel'])
  const mixed = [
    'tier-process',
    'tier-container',
    'tier-container:memory-limit',
    'tier-process:cpu-limit',
  ]
  const observed = { 'memory-limit': true, 'cpu-limit': true }
  expect(workloadGuarantees(mixed, 'process', observed)).toMatchObject({
    'memory-limit': false,
    'cpu-limit': true,
  })
  expect(workloadGuarantees(mixed, 'container', observed)).toMatchObject({
    'memory-limit': true,
    'cpu-limit': false,
  })
})

test('a process copy keeps the limits it started with, not the ones its node gives now', () => {
  const features = [
    'tier-process',
    'tier-process:memory-limit',
    'tier-process:cpu-limit',
  ]
  const both = { 'memory-limit': true, 'cpu-limit': true }
  expect(workloadGuarantees(features, 'process', both)).toMatchObject(both)
  expect(
    workloadGuarantees(features, 'process', {
      'memory-limit': true,
      'cpu-limit': false,
    }),
  ).toMatchObject({
    'memory-limit': true,
    'cpu-limit': false,
  })
  expect(workloadGuarantees(features, 'process', null)).toMatchObject({
    'memory-limit': false,
    'cpu-limit': false,
  })
  // A node that gives none never promises one, whatever a copy reported.
  expect(workloadGuarantees(['tier-process'], 'process', both)).toMatchObject({
    'memory-limit': false,
    'cpu-limit': false,
  })
})

test('public create names a missing guarantee and leaves compute untouched', async () => {
  const c = await publicContext()
  try {
    const before = c.nodes.calls.length
    const response = await c.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
      require: ['own-kernel'],
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    const body = await response.json()
    expect(body.error.code).toBe('no_room')
    expect(body.error.message).toContain('own-kernel')
    expect(c.nodes.calls.length).toBe(before)
    const ordinary = await c.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
    })
    expect(ordinary.status).toBe(StatusCodes.CREATED)
    const made = await ordinary.json()
    expect(made.guarantees).toEqual(guarantees([]))
  } finally {
    await c.close()
  }
})

test('an unavailable named tier is refused by name without contacting compute', async () => {
  const c = await publicContext()
  try {
    const before = c.nodes.calls.length
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'wasm',
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    const body = await response.json()
    expect(body.error.code).toBe('no_room')
    expect(body.error.message).toContain('wasm')
    expect(c.nodes.calls.length).toBe(before)
  } finally {
    await c.close()
  }
})

test('a template fork names a missing guarantee before contacting compute', async () => {
  const c = await publicContext()
  try {
    const warmed = await c.request('/templates', 'POST', {
      name: 'browser-policy-source',
      spec: {
        image: 'alpine:3.22',
        resources: { memoryMb: 512 },
        storage: { mountPath: '/data', sizeGb: 1 },
        ports: [],
      },
    })
    expect(warmed.status).toBe(StatusCodes.CREATED)
    const template = (await warmed.json()) as { id: string }
    const before = c.nodes.calls.filter((call) => call.method !== 'GET').length
    const response = await c.request('/sandboxes', 'POST', {
      template: template.id,
      require: ['browser-sandbox'],
    })
    expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    const body = await response.json()
    expect(body.error.code).toBe('no_room')
    expect(body.error.message).toContain('browser-sandbox')
    expect(c.nodes.calls.filter((call) => call.method !== 'GET').length).toBe(
      before,
    )
  } finally {
    await c.close()
  }
})

test('public rootless limits follow the current copy observation across controller gains', async () => {
  const c = await publicContext()
  try {
    const created = await c.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id } = (await created.json()) as { id: string }
    await c.report()
    const feature = contract['x-hermitbox-resources'].observedGuaranteesFeature
    const offered = [
      'tier-container',
      'tier-container:memory-limit',
      'tier-container:cpu-limit',
      'tier-container:private-pids',
    ]
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=${JSON.stringify([...offered, feature])}::jsonb`,
    )
    const view = async () => {
      const response = await c.request(`/sandboxes/${id}`)
      expect(response.status).toBe(StatusCodes.OK)
      return (await response.json()).guarantees
    }
    const limits = async (memory: boolean, cpu: boolean) => {
      await c.db.execute(sql`UPDATE fleet_observations SET report=jsonb_set(report,'{guarantees}',
        ${JSON.stringify({ 'memory-limit': memory, 'cpu-limit': cpu })}::jsonb) WHERE workload=${id}`)
    }
    await limits(false, false)
    expect(await view()).toMatchObject({
      'memory-limit': false,
      'cpu-limit': false,
      'private-pids': true,
    })
    await limits(true, false)
    expect(await view()).toMatchObject({
      'memory-limit': true,
      'cpu-limit': false,
    })
    await limits(true, true)
    expect(await view()).toMatchObject({
      'memory-limit': true,
      'cpu-limit': true,
    })
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=${JSON.stringify([feature])}::jsonb`,
    )
    expect(await view()).toMatchObject({
      'memory-limit': false,
      'cpu-limit': false,
    })
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=${JSON.stringify([...offered, feature])}::jsonb`,
    )
    await c.db.execute(
      sql`UPDATE fleet_observations SET epoch=epoch+1 WHERE workload=${id}`,
    )
    expect(await view()).toMatchObject({
      'memory-limit': false,
      'cpu-limit': false,
    })
    await c.db.execute(
      sql`UPDATE fleet_observations SET epoch=epoch-1,report=report-'guarantees' WHERE workload=${id}`,
    )
    expect(await view()).toMatchObject({
      'memory-limit': false,
      'cpu-limit': false,
    })
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=${JSON.stringify(offered)}::jsonb`,
    )
    expect(await view()).toMatchObject({
      'memory-limit': true,
      'cpu-limit': true,
    })
  } finally {
    await c.close()
  }
})

test('browser reporting follows the current copy while independent container guarantees stay on', async () => {
  const c = await publicContext()
  try {
    const created = await c.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
    })
    const { id } = (await created.json()) as { id: string }
    await c.report()
    const feature = contract['x-hermitbox-resources'].nativeBrowserPolicyFeature
    const offered = [
      'tier-container',
      'tier-container:browser-sandbox',
      'tier-container:memory-limit',
      'tier-container:private-network',
    ]
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=${JSON.stringify([...offered, feature])}::jsonb`,
    )
    const view = async () =>
      (await (await c.request(`/sandboxes/${id}`)).json()).guarantees
    const observed = async (on: boolean) =>
      c.db.execute(sql`UPDATE fleet_observations SET report=jsonb_set(report,'{guarantees}',
        ${JSON.stringify({ 'browser-sandbox': on })}::jsonb) WHERE workload=${id}`)
    await observed(false)
    expect(await view()).toMatchObject({
      'browser-sandbox': false,
      'memory-limit': true,
      'private-network': true,
    })
    await observed(true)
    expect((await view())['browser-sandbox']).toBe(true)
    await c.db.execute(
      sql`UPDATE fleet_observations SET epoch=epoch+1 WHERE workload=${id}`,
    )
    expect((await view())['browser-sandbox']).toBe(false)
    await c.db.execute(
      sql`UPDATE fleet_observations SET epoch=epoch-1,report=report-'guarantees' WHERE workload=${id}`,
    )
    expect((await view())['browser-sandbox']).toBe(false)
    await observed(true)
    const otherTier = offered.map((item) =>
      item === 'tier-container:browser-sandbox'
        ? 'tier-process:browser-sandbox'
        : item,
    )
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=${JSON.stringify([...otherTier, 'tier-process', feature])}::jsonb`,
    )
    expect(await view()).toMatchObject({
      'browser-sandbox': false,
      'memory-limit': true,
      'private-network': true,
    })
  } finally {
    await c.close()
  }
})

test('process host firewall requires the current copy to report verified enforcement', async () => {
  const c = await publicContext()
  try {
    const capability = 'tier-process:host-firewall'
    const announce = () =>
      c.db.execute(
        sql`UPDATE fleet_nodes SET features=features || ${JSON.stringify(['tier-process', 'tier-process:agent', capability])}::jsonb`,
      )
    await announce()
    await c.boxes.engine.refreshRegistry()
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'process',
    })
    expect(response.status).toBe(StatusCodes.CREATED)
    const { id } = await response.json()
    const firewall = async () => {
      const view = await c.request(`/sandboxes/${id}`)
      expect(view.status).toBe(StatusCodes.OK)
      return (await view.json()).guarantees['host-firewall']
    }
    await c.report()
    await announce()
    const observe = (value: boolean) =>
      c.db.execute(sql`UPDATE fleet_observations SET report=jsonb_set(report,'{guarantees}',
        ${JSON.stringify({ 'host-firewall': value })}::jsonb) WHERE workload=${id}`)

    await c.db.execute(
      sql`UPDATE fleet_observations SET report=report-'guarantees' WHERE workload=${id}`,
    )
    expect(await firewall()).toBe(false)
    await observe(false)
    expect(await firewall()).toBe(false)
    await observe(true)
    expect(await firewall()).toBe(true)
    await c.db.execute(
      sql`UPDATE fleet_observations SET epoch=epoch+1 WHERE workload=${id}`,
    )
    expect(await firewall()).toBe(false)
    await c.db.execute(
      sql`UPDATE fleet_observations SET epoch=epoch-1 WHERE workload=${id}`,
    )
    await c.db.execute(
      sql`UPDATE fleet_nodes SET features=features-${capability}::text`,
    )
    expect(await firewall()).toBe(false)
  } finally {
    await c.close()
  }
})
