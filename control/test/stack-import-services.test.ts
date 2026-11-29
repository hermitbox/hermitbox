// SPDX-License-Identifier: AGPL-3.0-only
/** Imported services fork the project's versioned snapshot and retain its recorded application. */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { NODE_PROJECT_IMAGE } from '../../templates/stacks/node-project.ts'
import { claimServiceDirectory } from '../src/stack-import-services.ts'
import { enrollStack } from '../src/stack-templates.ts'
import { publicContext } from './public-context.ts'

type Context = Awaited<ReturnType<typeof publicContext>>
async function register(
  c: Context,
  name: string,
  release: string,
  image = NODE_PROJECT_IMAGE,
) {
  async function create(path: string, body: unknown) {
    const reply = await c.request(path, 'POST', body)
    expect(reply.status, await reply.clone().text()).toBe(StatusCodes.CREATED)
    return reply.json()
  }
  const box = await create('/sandboxes', {
    image,
    env: { RELEASE: release },
    sparePorts: 3,
  })
  const snapshot = await create(`/sandboxes/${box.id}/snapshots`, {})
  return create(`/templates/${name}/versions`, {
    snapshot: snapshot.id,
    start: 'node server.mjs',
    preview: { port: 4567, check: ['node', 'ready.mjs'] },
    plan: { from: 'untrusted-layout', run: ['original setup already ran'] },
  })
}

test('services fork the latest imported version by name or ID, including a project-owned built-in name', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    const first = await register(c, 'nextjs', 'one')
    const reserved = 'nextjs@1+redis'
    const declared = await c.request('/templates', 'POST', {
      name: reserved,
      spec: { image: NODE_PROJECT_IMAGE },
    })
    expect(declared.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const published = await c.request(
      `/templates/${reserved}/versions`,
      'POST',
      { snapshot: first.snapshot },
    )
    expect(published.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    const create = async (template: string, entrypoint?: string[]) => {
      const response = await c.request('/sandboxes', 'POST', {
        template,
        services: ['redis'],
        entrypoint,
      })
      expect(response.status, await response.clone().text()).toBe(
        StatusCodes.CREATED,
      )
      return c.boxes.record((await response.json()).id, 'default')
    }
    const initial = await create('nextjs')
    expect(initial.spec.env?.RELEASE).toBe('one')
    expect(initial.spec.env?.REDIS_URL).toBe('redis://127.0.0.1:6379/0')
    expect(initial.spec.templatePreview).toEqual({
      port: 4567,
      check: ['node', 'ready.mjs'],
    })
    expect(initial.spec.sparePorts).toBe(3)
    expect((await create(first.id)).source_snapshot).toBe(
      initial.source_snapshot,
    )
    const newer = await register(c, 'nextjs', 'two')
    const second = await create(first.id, ['node', 'custom.mjs'])
    expect(second.source_snapshot).not.toBe(initial.source_snapshot)
    expect(second.spec.env?.RELEASE).toBe('two')
    expect(second.spec.entrypoint).toEqual([
      'node',
      '/data/.hermitbox/services/start-redis.cjs',
      'node',
      'custom.mjs',
    ])
    expect(second.spec.templatePreview).toBeUndefined()
    const copies =
      await c.db.execute(sql`SELECT t.spec->>'snapshot' AS source, t.stack->'files'->>'.hermitbox/services/app.sh' AS app,
        t.stack->'run' AS install FROM templates t WHERE t.project='default' AND t.stack IS NOT NULL`)
    expect(copies.rows.map((row) => row.source).sort()).toEqual(
      [first.snapshot, newer.snapshot].sort(),
    )
    for (const row of copies.rows) {
      expect(row.app).toBe('node server.mjs')
      expect(JSON.stringify(row.install)).not.toContain(
        'original setup already ran',
      )
    }
    expect(
      await enrollStack(c.db, 'another-project', first.id, ['redis']),
    ).toBeNull()
  } finally {
    await c.close()
  }
})

test('a project image with no service recipe cannot fall back to a built-in sharing its name', async () => {
  const c = await publicContext(undefined, ['workload-options'])
  try {
    await register(c, 'nextjs', 'custom', 'alpine:test')
    const response = await c.request('/sandboxes', 'POST', {
      template: 'nextjs',
      services: ['postgres'],
    })
    expect(response.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(await response.text()).toContain('image')
  } finally {
    await c.close()
  }
})

test('service preparation preserves project files and resumes only its own directory', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'hermitbox-import-'))
  const directory = join(workdir, '.hermitbox/services')
  const claim = (id: string) =>
    Bun.spawnSync(claimServiceDirectory(workdir, id))
  try {
    await mkdir(directory, { recursive: true })
    const existing = join(directory, 'app.sh')
    await writeFile(existing, 'project script')
    expect(claim('first').exitCode).not.toBe(0)
    expect(await readFile(existing, 'utf8')).toBe('project script')
    await rm(directory, { recursive: true })
    expect(claim('first').exitCode).toBe(0)
    expect(claim('first').exitCode).toBe(0)
    expect(claim('different').exitCode).not.toBe(0)
  } finally {
    await rm(workdir, { recursive: true, force: true })
  }
})
