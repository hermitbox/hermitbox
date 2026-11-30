// SPDX-License-Identifier: AGPL-3.0-only
/** The app builder (examples/app-builder) against a real deployment, with its scripted agent:
 * two people build at once, each turn is a version, a version restores and forks, the app's
 * database answers through its preview, the sandbox sleeps and wakes with its files kept, what it
 * can reach is reported against its guarantees, and the project exports as a git repository. */
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import type { Project, Version } from '../../examples/app-builder/project.ts'
import { startAppBuilder } from '../../examples/app-builder/serve.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

/** The `vite-react` template's dev server port. */
const PREVIEW_PORT = 5173
const GREEN = '#15803d'
const PURPLE = '#7e22ce'

test(
  'the app builder builds, versions, restores, forks, sleeps, wakes and exports apps',
  async () => {
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const directory = mkdtempSync(join(tmpdir(), 'app-builder-e2e-'))
        const builder = startAppBuilder({
          hb: c.sdk,
          agent: 'scripted',
          statePath: join(directory, 'projects.json'),
          port: 0,
        })
        const api = async <T>(path: string, body?: unknown) => {
          const response = await fetch(new URL(path, builder.url), {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          const value = await response.json()
          if (!response.ok) throw new Error(JSON.stringify(value))
          return value as T
        }
        const page = async (project: Project, path: string) => {
          const url = new URL(
            `/sandboxes/${project.sandbox}/ports/${PREVIEW_PORT}/${path}`,
            c.origin,
          )
          const response = await c.app(url.href)
          expect(response.status).toBe(StatusCodes.OK)
          return response.text()
        }
        const built = (id: string, count: number) =>
          until(
            `version ${count}`,
            async () => {
              const project = await api<Project>(`/api/projects/${id}`)
              return project.versions.length >= count && project
            },
            10 * MINUTE_MS,
          )
        try {
          // Two people build at once on one host.
          const [first, second] = await Promise.all([
            api<Project>('/api/projects', { owner: 'one', name: 'Groceries' }),
            api<Project>('/api/projects', { owner: 'two', name: 'Notes' }),
          ])
          expect(first.previewUrl).toBeTruthy()
          expect(first.sandbox).not.toBe(second.sandbox)
          await Promise.all([
            api(`/api/projects/${first.id}/turns`, {
              prompt: 'Make a grocery list called Groceries in green',
            }),
            api(`/api/projects/${second.id}/turns`, {
              prompt: 'Make notes called Notes in blue',
            }),
          ])
          let one = await built(first.id, 1)
          await built(second.id, 1)
          expect(await page(one, 'src/App.jsx')).toContain(GREEN)
          // The app's own API keeps its items in the sandbox's database.
          const items = await until('the app API', async () => {
            const text = await page(one, 'api/items')
            return text.startsWith('[') && text
          })
          expect(JSON.parse(items)).toEqual([])
          const tables = await api<{ table: string }[]>(
            `/api/projects/${first.id}/database`,
          )
          expect(tables.map((each) => each.table)).toContain('items')

          // A second turn is a second version; stepping back restores the first.
          await api(`/api/projects/${first.id}/turns`, {
            prompt: 'Now make it purple',
          })
          one = await built(first.id, 2)
          expect(await page(one, 'src/App.jsx')).toContain(PURPLE)
          const restored = await api<Project>(
            `/api/projects/${first.id}/restore`,
            { version: 1 },
          )
          expect(restored.sandbox).not.toBe(one.sandbox)
          expect(restored.versions.map((v: Version) => v.n)).toEqual([1])
          expect(await page(restored, 'src/App.jsx')).toContain(GREEN)

          // A fork tries another idea beside the first.
          const fork = await api<Project>(`/api/projects/${first.id}/fork`, {
            version: 1,
          })
          expect(fork.parent).toEqual({ project: first.id, version: 1 })
          expect(fork.previewUrl).toBeTruthy()
          await api(`/api/projects/${fork.id}/turns`, {
            prompt: 'Make it purple',
          })
          const forked = await built(fork.id, 2)
          expect(await page(forked, 'src/App.jsx')).toContain(PURPLE)
          expect(await page(restored, 'src/App.jsx')).toContain(GREEN)

          // What the app can reach, against what its sandbox guarantees.
          const status = (
            await api<
              Project & { status: { guarantees: Record<string, boolean> } }
            >(`/api/projects/${first.id}`)
          ).status
          const tries = await api<{ kind: string; outcome: string }[]>(
            `/api/projects/${first.id}/reach`,
          )
          expect(tries.some((each) => each.kind === 'metadata')).toBe(true)
          if (status.guarantees['host-firewall'])
            for (const each of tries.filter((t) => t.kind !== 'internet'))
              expect(each).toMatchObject({ outcome: 'blocked' })

          // Sleep, then the preview wakes it with its files as they were.
          const slept = await api<{ state: string }>(
            `/api/projects/${first.id}/sleep`,
            {},
          )
          expect(['sleeping', 'resting']).toContain(slept.state)
          expect(await page(restored, 'src/App.jsx')).toContain(GREEN)
          await until('the woken sandbox', async () => {
            const box = await c.sdk.sandbox(restored.sandbox, { wake: false })
            return box.state === 'running'
          })

          // Export: a git repository with the app's files and no installed packages.
          const exported = await api<{ commit: string; bundle: string }>(
            `/api/projects/${first.id}/export`,
            {},
          )
          expect(exported.commit).toMatch(/^[0-9a-f]{40}$/)
          const bundle = await fetch(new URL(exported.bundle, builder.url))
          const path = join(directory, 'project.bundle')
          await Bun.write(path, await bundle.arrayBuffer())
          const clone = join(directory, 'clone')
          expect(spawnSync('git', ['clone', '-q', path, clone]).status).toBe(0)
          expect(readFileSync(join(clone, 'src/App.jsx'), 'utf8')).toContain(
            GREEN,
          )
          expect(
            spawnSync('git', ['-C', clone, 'ls-files', 'node_modules']).stdout
              .length,
          ).toBe(0)
        } finally {
          builder.stop()
          rmSync(directory, { recursive: true, force: true })
        }
      },
    )
  },
  30 * MINUTE_MS,
)
