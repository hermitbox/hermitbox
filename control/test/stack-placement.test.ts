// SPDX-License-Identifier: AGPL-3.0-only
/** Project warms progress independently of lifecycle locks and a fresh server admits the default image. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import contract from '../../openapi/node-writes.openapi.json'
import { nextProject } from '../../templates/stacks/nextjs/project.ts'
import { PYTHON_PROJECT_IMAGE } from '../../templates/stacks/python/project.ts'
import { makeSchema } from '../src/api-schemas.ts'
import { ensureProject } from '../src/project-admission.ts'
import { one } from '../src/sql.ts'
import { enrollStack } from '../src/stack-templates.ts'
import { publicContext } from './public-context.ts'

test('a standard container server admits the shipped stack by its exact image digest', () => {
  expect(defaultAllowedImages(false)).toContain(nextProject().from)
  expect(defaultAllowedImages(false)).toContain(PYTHON_PROJECT_IMAGE)
})

test('cold requests for two projects can share one lifecycle lock connection', async () => {
  const c = await publicContext(undefined, ['workload-options'], 1)
  try {
    await ensureProject(c.db, 'another-project')
    const request = makeSchema.parse({ template: 'nextjs' })
    const replies = await Promise.allSettled(
      ['default', 'another-project'].map((project) =>
        c.model.create(project, request),
      ),
    )
    for (const reply of replies) {
      if (reply.status === 'rejected') throw reply.reason
      expect(reply.value.templatePreview?.port).toBe(3000)
    }
  } finally {
    await c.close()
  }
}, 30000)

test('a rootless container node can warm a project and still rejects explicit unsupported limits', async () => {
  const c = await publicContext(undefined, [
    'multi-tier',
    'tier-container',
    'cpu-reservation',
    'workload-options',
    contract['x-hermitbox-resources'].unenforcedMemoryFeature,
  ])
  try {
    for (const variant of [{}, { services: ['redis'] }]) {
      const request = { template: 'nextjs', ...variant }
      const response = await c.request('/sandboxes', 'POST', request)
      expect(response.status, await response.clone().text()).toBe(
        StatusCodes.CREATED,
      )
      const view = await response.json()
      expect(
        (await c.boxes.record(view.id, 'default')).spec.resourceDefaults,
      ).toEqual({
        memory: true,
        cpu: true,
      })
      const limited = await c.request('/sandboxes', 'POST', {
        ...request,
        units: 2,
      })
      expect(limited.status).not.toBe(StatusCodes.CREATED)
      expect(await limited.text()).toContain('required guarantees')
    }
  } finally {
    await c.close()
  }
})

test('a browser project keeps its ordinary user and inner browser sandbox with extra guarantees', async () => {
  const c = await publicContext(undefined, [
    'workload-options',
    'tier-container:browser-sandbox',
    'tier-container:memory-limit',
    contract['x-hermitbox-resources'].nativeBrowserPolicyFeature,
  ])
  try {
    const box = await c.model.create(
      'default',
      makeSchema.parse({
        template: 'playwright',
        require: ['memory-limit'],
      }),
    )
    const { spec } = await c.boxes.record(box.id, 'default')
    expect(spec.user).toBe('1000:1000')
    expect(spec.require).toContain('memory-limit')
    expect(spec.require).toContain('browser-sandbox')
  } finally {
    await c.close()
  }
})

test('desktop preparation retains its declared port reservations and ordinary user', async () => {
  const c = await publicContext()
  try {
    const template = await enrollStack(c.db, 'default', 'desktop')
    if (!template) throw new Error('Missing built-in desktop project')
    const saved = await one<{ spec: { sparePorts?: number; user?: string } }>(
      c.db,
      sql`SELECT spec FROM templates WHERE id = ${template.id} AND project = 'default'`,
    )
    expect(saved?.spec.user).toBe('1000:1000')
    expect(saved?.spec.sparePorts).toBe(3)
  } finally {
    await c.close()
  }
})
