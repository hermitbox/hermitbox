// SPDX-License-Identifier: AGPL-3.0-only
/** Released stack names select runnable, reproducible projects in both the CLI and sandbox API. */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const [name, view] of [
  ['vite-react', 'src/App.jsx'],
  ['vue', 'src/App.vue'],
] as const) {
  test(`${name} ships a runnable project with a locked install, tests and preview`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing project')
    expect(plan.from).toMatch(/@sha256:[a-f0-9]{64}$/)
    for (const file of [
      'index.html',
      'package.json',
      'package-lock.json',
      'AGENTS.md',
      view,
    ])
      expect(typeof plan.files[file]).toBe('string')
    const manifest = JSON.parse(plan.files['package.json'] as string)
    expect(manifest.scripts.test).toBeString()
    expect(manifest.scripts.build).toBeString()
    expect(plan.preview?.check).toBeDefined()
    expect(plan.start).toBeString()
  })
}

test("every stack's Vite base from the preview path ends with a slash", () => {
  // Vite keeps a base without its closing slash as BASE_URL, so an app joining a path onto it
  // would ask for `.../5173api` instead of `.../5173/api`.
  const root = new URL('../../templates/stacks/', import.meta.url).pathname
  const configs = [...new Bun.Glob('*/vite.config.mjs').scanSync(root)]
  expect(configs.length).toBeGreaterThan(0)
  for (const config of configs) {
    const text = readFileSync(join(root, config), 'utf8')
    // Vite's own base, not a framework's router base such as SvelteKit's `paths.base`.
    const base =
      /(?<!paths: \{ )\bbase:\s*(`[^`]*`|[^,}\n]+)/.exec(text)?.[1]?.trim() ??
      ''
    if (base.includes('HERMITBOX_PREVIEW_PATH'))
      expect(base, config).toMatch(/\|\| ''\}\/`$/)
  }
})
