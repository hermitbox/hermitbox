// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Changing a sandbox's network through the public API, against real Postgres: applied on a node
 * that enforces it, refused on one that can't and while the sandbox has no running or stopped copy,
 * and read back from the sandbox's view.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { NodeRefused } from '../src/node-client.ts'
import { SandboxUpkeep } from '../src/sandbox-upkeep.ts'
import type { Sandbox } from '../src/sandboxes.ts'
import { rows } from '../src/sql.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

type Context = Awaited<ReturnType<typeof publicContext>>
type View = Pick<Sandbox, 'id' | 'state' | 'network'>

const make = async (ctx: Context) => {
  const made = await ctx.request('/sandboxes', 'POST', { image: 'alpine:3.22' })
  expect(made.status).toBe(StatusCodes.CREATED)
  return (await made.json()) as View
}
const change = (ctx: Context, id: string, body: unknown) =>
  ctx.app.request(`http://control.test/v1/sandboxes/${id}/network`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ctx.credential.key}`,
      'content-type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const networkEvents = async (ctx: Context, id: string) =>
  rows<{ data: { network: string } }>(
    ctx.db,
    sql`SELECT data FROM fleet_events WHERE workload=${id} AND kind='sandbox.network' ORDER BY id`,
  )
/** The network the sandbox's view shows, read back as a caller reads it: one sandbox, and the
 * same sandbox in the project's list. Both always agree with what control stored. */
const network = async (ctx: Context, id: string) => {
  const one = (await (await ctx.request(`/sandboxes/${id}`)).json()) as View
  const listed = (
    (await (await ctx.request('/sandboxes')).json()) as { sandboxes: View[] }
  ).sandboxes.find((box) => box.id === id)
  expect(listed?.network).toBe(one.network)
  expect((await ctx.boxes.record(id)).spec.network).toBe(one.network)
  return one.network
}
/** The spec the node was last given for this sandbox. */
const applied = (ctx: Context, id: string) =>
  ctx.nodes.calls.findLast(
    (call) => call.method === 'PUT' && call.path === `/v1/workloads/${id}`,
  )?.body as { network?: string } | undefined

describe.skipIf(!hasDatabase)('network policy changes', () => {
  let ctx: Context
  beforeAll(async () => {
    ctx = await publicContext(undefined, [
      'network-policy',
      'tier-container:network-policy',
    ])
  })
  afterAll(async () => {
    await ctx?.close()
  })

  test('a running sandbox is cut off from the internet and stays running', async () => {
    const box = await make(ctx)
    expect(await network(ctx, box.id)).toBe('internet')
    const cut = await change(ctx, box.id, { network: 'none' })
    expect(cut.status).toBe(StatusCodes.OK)
    expect(await cut.json()).toMatchObject({
      id: box.id,
      state: 'running',
      network: 'none',
    })
    expect(await network(ctx, box.id)).toBe('none')
    expect(applied(ctx, box.id)?.network).toBe('none')
    expect((await networkEvents(ctx, box.id)).map((e) => e.data)).toEqual([
      { network: 'none' },
    ])
    const again = await change(ctx, box.id, { network: 'none' })
    expect(again.status).toBe(StatusCodes.OK)
    expect(await networkEvents(ctx, box.id)).toHaveLength(1)
    const view = (await (
      await ctx.request(`/sandboxes/${box.id}`)
    ).json()) as View
    expect(view.state).toBe('running')
    expect(await network(ctx, box.id)).toBe('none')
    await ctx.boxes.delete(box.id)
  })

  test('a stopped sandbox takes the change and stays stopped; a sleeping one is refused', async () => {
    const stopped = await make(ctx)
    await ctx.request(`/sandboxes/${stopped.id}/stop`, 'POST')
    const changed = await change(ctx, stopped.id, { network: 'none' })
    expect(changed.status).toBe(StatusCodes.OK)
    expect(((await changed.json()) as View).state).toBe('stopped')
    expect(await network(ctx, stopped.id)).toBe('none')
    const sleeping = await make(ctx)
    await ctx.request(`/sandboxes/${sleeping.id}/sleep`, 'POST')
    const refused = await change(ctx, sleeping.id, { network: 'none' })
    expect(refused.status).toBe(StatusCodes.CONFLICT)
    expect(
      ((await refused.json()) as { error: { code: string } }).error.code,
    ).toBe('not_running')
    const view = (await (
      await ctx.request(`/sandboxes/${sleeping.id}`)
    ).json()) as View
    expect(view.state).toBe('sleeping')
    expect(await network(ctx, sleeping.id)).toBe('internet')
    expect(await networkEvents(ctx, sleeping.id)).toHaveLength(0)
    await ctx.boxes.delete(stopped.id)
    await ctx.boxes.delete(sleeping.id)
  })

  test('a change the node fails to apply is kept as intent and applied by the next upkeep', async () => {
    const box = await make(ctx)
    ctx.nodes.once(/^PUT /, async () => {
      throw new NodeRefused(
        StatusCodes.SERVICE_UNAVAILABLE,
        'unavailable',
        'node busy',
        null,
      )
    })
    const failed = await change(ctx, box.id, { network: 'none' })
    expect(failed.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    // Until it is applied, nothing routes to it as if it ran with the policy it asked for, and
    // its view shows the policy it holds beside the state that says it isn't running under it.
    expect((await ctx.boxes.record(box.id)).state).toBe('failed')
    expect(
      await (await ctx.request(`/sandboxes/${box.id}`)).json(),
    ).toMatchObject({ state: 'failed', network: 'none' })
    await new SandboxUpkeep(ctx.boxes).upkeep()
    expect((await ctx.boxes.record(box.id)).state).toBe('running')
    expect(applied(ctx, box.id)?.network).toBe('none')
    await ctx.boxes.delete(box.id)
  })

  test('a malformed change is refused before anything is applied', async () => {
    const box = await make(ctx)
    for (const body of [
      { network: 'lan' },
      { network: 'none', extra: true },
      {},
    ]) {
      const refused = await change(ctx, box.id, body)
      expect(refused.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    }
    const broken = await change(ctx, box.id, '{"network":')
    expect(broken.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(await broken.json()).toEqual({
      error: { code: 'invalid_request', message: 'Invalid JSON body' },
    })
    expect(await networkEvents(ctx, box.id)).toHaveLength(0)
    expect(
      (await change(ctx, 'no-such-sandbox', { network: 'none' })).status,
    ).toBe(StatusCodes.NOT_FOUND)
    await ctx.boxes.delete(box.id)
  })
})

describe.skipIf(!hasDatabase)('network policy on a node without it', () => {
  let ctx: Context
  beforeAll(async () => {
    ctx = await publicContext()
  })
  afterAll(async () => {
    await ctx?.close()
  })

  test('the change is refused, naming what is missing, and the sandbox keeps its network', async () => {
    const box = await make(ctx)
    const refused = await change(ctx, box.id, { network: 'none' })
    expect(refused.status).toBe(StatusCodes.NOT_IMPLEMENTED)
    expect(await refused.json()).toEqual({
      error: {
        code: 'unsupported',
        message: 'This node has no network-policy feature',
      },
    })
    const view = (await (
      await ctx.request(`/sandboxes/${box.id}`)
    ).json()) as View
    expect(view.state).toBe('running')
    expect(await network(ctx, box.id)).toBe('internet')
    expect(await networkEvents(ctx, box.id)).toHaveLength(0)
    await ctx.boxes.delete(box.id)
  })
})
