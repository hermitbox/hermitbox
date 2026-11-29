// SPDX-License-Identifier: AGPL-3.0-only
/** Private builders prepare through their current node while the public edge keeps them hidden. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { nextProject } from '../../templates/stacks/nextjs/project.ts'
import { EdgeService } from '../src/edge-service.ts'
import { decodeHandle } from '../src/handle.ts'
import type { CallOptions, NodeAddress } from '../src/node-client.ts'
import { Projects } from '../src/projects.ts'
import { publicContext } from './public-context.ts'

test('first-use preparation writes and executes on the assigned node without a public builder route', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    if (!c.boxes.projects) throw Error('Missing project admission')
    await new Projects(c.boxes.projects, c.boxes).set('default', {
      maxExecTimeout: 23,
    })
    const edges = new EdgeService(c.db, c.boxes, 'sandboxes.test')
    let builder: { id: string; node: string; epoch: number } | undefined
    const prepare = c.model.prepareStack
    if (!prepare) throw Error('Missing stack preparation')
    c.model.prepareStack = async (plan, id, project) => {
      const box = await c.boxes.record(id, project)
      if (!box.handle) throw Error('Missing builder placement')
      const { node, epoch } = decodeHandle(box.handle)
      if (!node) throw Error('No assigned node')
      builder = { id, node, epoch }
      expect(box.internal).toBe(true)
      expect(box.state).toBe('running')
      expect(
        (await edges.routes(true)).routes.some((r) => r.sandbox === id),
      ).toBe(false)
      await prepare(plan, id, project)
    }

    // The ordinary agent peer in this fixture otherwise answers requests for every sandbox.
    const request = c.agents.request.bind(c.agents)
    c.agents.request = async (origin, path, init) => {
      const id = new URL(origin).pathname.split('/')[2]
      if (
        id === builder?.id &&
        !(await edges.routes(true)).routes.some((r) => r.sandbox === id)
      )
        return new Response(null, { status: StatusCodes.NOT_FOUND })
      return request(origin, path, init)
    }
    const files = new Map<string, string>()
    const transfer = c.nodes.transfer.bind(c.nodes)
    c.nodes.transfer = async (node, method, path, options) => {
      if (!builder) throw Error('Missing builder during file write')
      const url = new URL(path, 'https://node.test')
      expect([node.id, method, url.pathname, options.epoch]).toEqual([
        builder.node,
        'PUT',
        `/v1/workloads/${builder.id}/files/content`,
        builder.epoch,
      ])
      const body = await new Response(options.body).text()
      files.set(url.searchParams.get('path') ?? '', body)
      return transfer(node, method, path, {
        ...options,
        body: new Response(body).body ?? undefined,
      })
    }
    const reply = await c.request('/sandboxes', 'POST', { template: 'nextjs' })
    expect(reply.status, await reply.clone().text()).toBe(StatusCodes.CREATED)
    const plan = nextProject()
    expect(files.get('app/page.jsx')).toBe(plan.files['app/page.jsx'])
    if (!builder) throw Error('Missing builder')
    const execPath = `/v1/workloads/${builder.id}/exec`
    const commands = c.nodes.calls.filter((r) => r.path === execPath)
    for (const r of commands) {
      expect([r.node, r.method, r.epoch]).toEqual([
        builder.node,
        'POST',
        builder.epoch,
      ])
      expect(r.body).toMatchObject({ timeoutSeconds: 23 })
    }
    for (const step of [...plan.run, plan.ready])
      expect(
        commands.some((r) =>
          (r.body as { command: string[] }).command.includes(step),
        ),
      ).toBe(true)
    expect(
      c.nodes.calls.some(
        (r) => r.path === `/v1/workloads/${builder?.id}/agent-token`,
      ),
    ).toBe(false)
  } finally {
    await c.close()
  }
}, 15000)

test('stack preparation rejects public sandboxes and builders belonging to another project', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    const prepare = c.model.prepareStack
    if (!prepare) throw Error('Missing stack preparation')
    c.model.prepareStack = async (plan, id, project) => {
      const before = c.nodes.calls.length
      await expect(prepare(plan, id, 'another-project')).rejects.toMatchObject({
        code: 'not_found',
      })
      expect(c.nodes.calls).toHaveLength(before)
      await prepare(plan, id, project)
    }
    const reply = await c.request('/sandboxes', 'POST', { template: 'nextjs' })
    expect(reply.status, await reply.clone().text()).toBe(StatusCodes.CREATED)
    const { id } = await reply.json()
    const before = c.nodes.calls.length
    await expect(prepare(nextProject(), id, 'default')).rejects.toMatchObject({
      code: 'not_running',
    })
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

for (const change of ['reduce timeout', 'stop builder'] as const) {
  test(`the next private operation observes a project change: ${change}`, async () => {
    const c = await publicContext(undefined, ['workload-options'])
    try {
      if (!c.boxes.projects) throw Error('Missing project admission')
      const projects = new Projects(c.boxes.projects, c.boxes)
      const timeouts: number[] = []
      let writes = 0
      const call = c.nodes.call.bind(c.nodes)
      c.nodes.call = async <T>(
        node: NodeAddress,
        method: string,
        path: string,
        options: CallOptions = {},
      ) => {
        const id = /^\/v1\/workloads\/([^/]+)\/exec$/.exec(path)?.[1]
        const result = await call<T>(node, method, path, options)
        if (id) {
          timeouts.push(
            (options.body as { timeoutSeconds: number }).timeoutSeconds,
          )
          if (timeouts.length === 1) {
            if (change === 'reduce timeout')
              await projects.set('default', { maxExecTimeout: 1 })
            else await c.boxes.stop(id, 'default')
          }
        }
        return result
      }
      const transfer = c.nodes.transfer.bind(c.nodes)
      c.nodes.transfer = async (...args) => {
        writes++
        return transfer(...args)
      }
      const reply = await c.request('/sandboxes', 'POST', {
        template: 'nextjs',
      })
      if (change === 'reduce timeout') {
        expect(reply.status, await reply.clone().text()).toBe(
          StatusCodes.CREATED,
        )
        expect(timeouts.length).toBeGreaterThan(1)
        expect(timeouts.slice(1).every((timeout) => timeout === 1)).toBe(true)
      } else {
        expect(reply.ok).toBe(false)
        expect(writes).toBe(0)
      }
    } finally {
      await c.close()
    }
  })
}

test('a project with execution disabled receives its quota error before any private builder command', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    if (!c.boxes.projects) throw Error('Missing project admission')
    await new Projects(c.boxes.projects, c.boxes).set('default', {
      maxExecTimeout: 0,
    })
    const reply = await c.request('/sandboxes', 'POST', { template: 'nextjs' })
    expect(await reply.json()).toMatchObject({
      error: { code: 'limit_exceeded', details: { name: 'maxExecTimeout' } },
    })
    expect(c.nodes.calls.some((call) => call.path.endsWith('/exec'))).toBe(
      false,
    )
  } finally {
    await c.close()
  }
})
