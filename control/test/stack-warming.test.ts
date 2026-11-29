// SPDX-License-Identifier: AGPL-3.0-only
/** First requests prepare a shared project copy, and later forks reuse only complete snapshots. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { publicContext } from './public-context.ts'

test('concurrent first Next.js requests fork one prepared project copy', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    const create = () => c.request('/sandboxes', 'POST', { template: 'nextjs' })
    const responses = await Promise.all([create(), create()])
    for (const response of responses)
      expect(response.status, await response.clone().text()).toBe(
        StatusCodes.CREATED,
      )
    const boxes = await Promise.all(
      responses.map((response) => response.json()),
    )
    expect(boxes[0].id).not.toBe(boxes[1].id)
    expect(boxes.map((box) => box.templatePreview?.port)).toEqual([3000, 3000])
    const ready =
      await c.db.execute(sql`SELECT c.snapshot, c.sandbox FROM template_copies c
      JOIN templates t ON c.template=t.id WHERE t.project='default' AND t.name='nextjs'`)
    expect(ready.rows).toHaveLength(1)
    const { snapshot, sandbox } = ready.rows[0] ?? {}
    expect(snapshot).toBeString()
    expect(
      (await c.request(`/sandboxes/${sandbox}/snapshots/${snapshot}`, 'DELETE'))
        .status,
    ).toBe(StatusCodes.FORBIDDEN)
    expect((await c.request(`/sandboxes/${sandbox}`, 'DELETE')).status).toBe(
      StatusCodes.FORBIDDEN,
    )
    expect(
      c.nodes.calls.filter(
        (call) =>
          call.path === `/v1/workloads/${sandbox}/exec` &&
          JSON.stringify(call.body).includes('npm ci'),
      ),
    ).toHaveLength(1)
    const next = await create()
    expect(next.status).toBe(StatusCodes.CREATED)
    const forks = await c.db.execute(
      sql`SELECT source_snapshot FROM sandboxes WHERE project='default' AND NOT internal`,
    )
    expect(forks.rows.map((row) => row.source_snapshot)).toEqual([
      snapshot,
      snapshot,
      snapshot,
    ])
    expect(
      c.nodes.calls.filter(
        (call) =>
          call.path === `/v1/workloads/${sandbox}/exec` &&
          JSON.stringify(call.body).includes('npm ci'),
      ),
    ).toHaveLength(1)
  } finally {
    await c.close()
  }
})

test('an explicitly registered project template stays in charge of its name', async () => {
  const c = await publicContext()
  try {
    const registered = await c.request('/templates', 'POST', {
      name: 'nextjs',
      spec: { image: 'alpine:test' },
    })
    expect(registered.status).toBe(StatusCodes.CREATED)
    const made = await c.request('/sandboxes', 'POST', { template: 'nextjs' })
    expect(made.status).toBe(StatusCodes.CREATED)
    expect((await made.json()).templatePreview).toBeUndefined()
    expect(
      (
        await c.request('/sandboxes', 'POST', {
          template: 'unpublished-template',
        })
      ).status,
    ).toBe(StatusCodes.NOT_FOUND)
  } finally {
    await c.close()
  }
})

test('failed stack preparation can resume its builder without publishing a partial snapshot', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    const prepare = c.model.prepareStack
    if (!prepare) throw new Error('Stack preparation is unavailable')
    c.model.prepareStack = async () => {
      throw new Error('fixture preparation failed')
    }
    const create = () => c.request('/sandboxes', 'POST', { template: 'nextjs' })
    expect((await create()).ok).toBe(false)
    const copies = () =>
      c.db.execute(
        sql`SELECT c.sandbox,c.snapshot,c.error,b.state FROM template_copies c JOIN sandboxes b ON b.id=c.sandbox WHERE b.project='default'`,
      )
    const failed = (await copies()).rows[0]
    expect(failed).toMatchObject({
      snapshot: null,
      error: 'not_ready',
      state: 'stopped',
    })
    c.model.prepareStack = prepare
    const fork = await create()
    expect(fork.status, await fork.clone().text()).toBe(StatusCodes.CREATED)
    expect((await copies()).rows[0]).toMatchObject({
      sandbox: failed?.sandbox,
      snapshot: expect.any(String),
      error: null,
      state: 'stopped',
    })
  } finally {
    await c.close()
  }
})
