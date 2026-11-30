// SPDX-License-Identifier: AGPL-3.0-only
/** Check CLI snapshot cleanup when a fork is refused or its outcome cannot be confirmed. */

import { expect, test } from 'bun:test'
import type { ProjectAdmission } from '../../control/src/project-admission.ts'
import { Projects } from '../../control/src/projects.ts'
import { hasDatabase } from '../../control/test/nodes.ts'
import { publicContext } from '../../control/test/public-context.ts'

for (const outcome of ['admission refused', 'result unknown'] as const) {
  test.skipIf(!hasDatabase)(
    `fork cleans up its snapshot only after a definite refusal: ${outcome}`,
    async () => {
      const c = await publicContext()
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          const resp = await c.app.fetch(request)
          if (
            outcome === 'result unknown' &&
            request.method === 'POST' &&
            new URL(request.url).pathname.startsWith('/v1/snapshots/')
          ) {
            expect(resp.status).toBe(201)
            return Response.json(
              { error: { code: 'limit_exceeded', message: 'Gateway limit' } },
              { status: 502 },
            )
          }
          return resp
        },
      })
      try {
        const made = await c.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          labels: { 'hermitbox.coding-agent': 'codex' },
        })
        expect(made.status).toBe(201)
        const { id } = await made.json()
        const original = await c.boxes.snapshot(id, 'default')
        if (outcome === 'admission refused') {
          const projects = new Projects(
            c.boxes.projects as ProjectAdmission,
            c.boxes,
          )
          await projects.set('default', { maxSandboxes: 1 })
        }
        const child = Bun.spawn(
          [process.execPath, 'cli/src/main.ts', 'fork', id],
          {
            env: {
              ...process.env,
              HERMITBOX_API_URL: server.url.href,
              HERMITBOX_API_KEY: c.credential.key,
            },
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'pipe',
          },
        )
        const stderr = await new Response(child.stderr).text()
        expect(await child.exited).toBe(1)
        expect((await c.boxes.record(id, 'default')).state).toBe('running')
        const snapshots = (await c.boxes.snapshots(id, 'default')).map(
          (snapshot) => snapshot.id,
        )
        if (outcome === 'admission refused') {
          expect(stderr).toContain('maxSandboxes')
          expect(snapshots).toEqual([original.id])
        } else {
          expect(snapshots).toContain(original.id)
          expect(snapshots).toHaveLength(2)
        }
      } finally {
        server.stop(true)
        await c.close()
      }
    },
  )
}

test.skipIf(!hasDatabase)(
  "fork copies the source's labels and idle, and adds none of its own",
  async () => {
    const c = await publicContext()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: c.app.fetch,
    })
    const fork = async (id: string) => {
      const child = Bun.spawn(
        [process.execPath, 'cli/src/main.ts', 'fork', id],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: server.url.href,
            HERMITBOX_API_KEY: c.credential.key,
          },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      return (await c.boxes.record(JSON.parse(stdout).id, 'default')).spec
    }
    try {
      for (const idle of [undefined, 120]) {
        const made = await c.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          labels: { team: 'web' },
          ...(idle === undefined ? {} : { idle }),
        })
        expect(made.status).toBe(201)
        const spec = await fork((await made.json()).id)
        expect(spec.labels).toMatchObject({ team: 'web' })
        expect(spec.idle).toBe(idle)
      }
    } finally {
      server.stop(true)
      await c.close()
    }
  },
)
