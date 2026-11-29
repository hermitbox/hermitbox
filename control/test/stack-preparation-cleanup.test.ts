// SPDX-License-Identifier: AGPL-3.0-only
/** Private build failures release their running quota and retain a retryable copy. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { Projects } from '../src/projects.ts'
import { one } from '../src/sql.ts'
import { publicContext } from './public-context.ts'

for (const expiry of ['project', 'builder'] as const) {
  test(`${expiry} expiry during template preparation releases the builder and permits a new request`, async () => {
    const c = await publicContext(undefined, ['workload-options'])
    try {
      if (!c.boxes.projects) throw Error('Missing project admission')
      const projects = new Projects(c.boxes.projects, c.boxes)
      const copy = () =>
        one<{ sandbox: string; snapshot: string | null; error: string | null }>(
          c.db,
          sql`
          SELECT c.sandbox,c.snapshot,c.error FROM template_copies c JOIN templates t ON t.id=c.template
          WHERE t.project='default' AND t.name='nextjs'`,
        )
      const state = (id: string) =>
        one<{ state: string; internal: boolean; quota_running: boolean }>(
          c.db,
          sql`
          SELECT state,internal,quota_running FROM sandboxes WHERE id=${id} AND project='default'`,
        )
      const create = () =>
        c.request('/sandboxes', 'POST', { template: 'nextjs' })
      let original = ''
      c.nodes.once(/^POST \/v1\/workloads\/[^/]+\/exec$/, async (answer) => {
        const result = await answer()
        const pending = await copy()
        if (!pending) throw Error('Missing template builder')
        original = pending.sandbox
        if (expiry === 'project') {
          await projects.set('default', { expiresAt: '2000-01-01T00:00:00Z' })
        } else {
          await c.db.execute(sql`UPDATE sandboxes SET expires_at=now()-interval '1 second'
            WHERE id=${original} AND internal AND project='default'`)
        }
        return result
      })

      const refused = await create()
      expect(refused.status).toBe(
        expiry === 'project' ? StatusCodes.FORBIDDEN : StatusCodes.GONE,
      )
      expect(await state(original)).toEqual({
        state: 'stopped',
        internal: true,
        quota_running: false,
      })
      expect(await copy()).toMatchObject({ snapshot: null, error: 'not_ready' })
      if (expiry === 'project')
        await projects.set('default', { expiresAt: null })

      const retried = await create()
      expect(retried.status, await retried.clone().text()).toBe(
        StatusCodes.CREATED,
      )
      const ready = await copy()
      if (!ready) throw Error('Missing ready template copy')
      expect(ready.snapshot).toBeString()
      expect(ready.error).toBeNull()
      if (expiry === 'builder') expect(ready.sandbox).not.toBe(original)
      expect(await state(original)).toEqual({
        state: 'stopped',
        internal: true,
        quota_running: false,
      })
      const fork = await retried.json()
      expect(
        await one(
          c.db,
          sql`SELECT 1 FROM sandboxes WHERE id=${fork.id} AND NOT internal
        AND source_snapshot=${ready.snapshot}`,
        ),
      ).not.toBeNull()
    } finally {
      await c.close()
    }
  }, 15000)
}
