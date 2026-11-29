// SPDX-License-Identifier: Apache-2.0
/** Real sandbox handles are the authority for life cycle actions and snapshot membership. */
import { expect, test } from 'bun:test'
import { Hermitbox } from '../src/index.ts'
import { sandboxTools } from '../src/model-tools.ts'

test('lifecycle tools act only on the provided sandbox and its snapshots', async () => {
  const paths: string[] = []
  const view = { id: 'box', state: 'running', isolation: 'process' }
  const box = await new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path === '/v1/sandboxes/box') return Response.json(view)
      if (path === '/v1/sandboxes/box/snapshots')
        return Response.json(
          init?.method === 'POST'
            ? { id: 'ours' }
            : { snapshots: [{ id: 'ours' }] },
        )
      if (path === '/v1/snapshots/ours/sandboxes') {
        expect(new Headers(init?.headers).get('idempotency-key')).toBe('once')
        return Response.json({ ...view, id: 'copy' })
      }
      if (path === '/v1/sandboxes/box/sleep')
        return Response.json({ sandbox: { ...view, state: 'sleeping' } })
      if (path === '/v1/sandboxes/box/wake')
        return Response.json({ sandbox: view })
      throw new Error('Unexpected sandbox request')
    }) as typeof fetch,
  }).sandbox('box')
  const tools = sandboxTools(box)
  expect(await tools.sandbox_snapshot!.execute({})).toEqual({ id: 'ours' })
  expect(
    await tools.sandbox_fork!.execute({ snapshot: 'foreign' }),
  ).toMatchObject({
    error: expect.any(String),
  })
  expect(
    await tools.sandbox_fork!.execute({ snapshot: 'ours', key: 'once' }),
  ).toEqual({ id: 'copy' })
  expect(await tools.sandbox_sleep!.execute({})).toEqual({
    id: 'box',
    state: 'sleeping',
  })
  expect(await tools.sandbox_wake!.execute({})).toEqual({
    id: 'box',
    state: 'running',
  })
  expect(paths).not.toContain('/v1/snapshots/foreign/sandboxes')
  for (const options of [{ readOnly: true }, { cwd: 'project' }]) {
    const selected = sandboxTools(box, options)
    for (const name of [
      'sandbox_snapshot',
      'sandbox_fork',
      'sandbox_sleep',
      'sandbox_wake',
    ])
      expect(selected).not.toHaveProperty(name)
  }
})
