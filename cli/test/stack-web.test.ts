// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const [name, dependency, page] of [
  ['sveltekit', '@sveltejs/kit', 'src/routes/+page.svelte'],
  ['astro', 'astro', 'src/pages/index.astro'],
] as const) {
  test(`${name} ships a pinned, buildable project and an editable page`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error(`Missing ${name} project`)
    const manifest = JSON.parse(String(plan.files['package.json']))
    const lock = JSON.parse(String(plan.files['package-lock.json']))
    expect(lock.packages[`node_modules/${dependency}`].version).toBe(
      manifest.devDependencies[dependency],
    )
    expect(lock.packages[`node_modules/${dependency}`].integrity).toMatch(
      /^sha512-/,
    )
    expect(plan.files[page]).toContain('Welcome to hermitbox')
    expect(plan.files['AGENTS.md']).toContain('npm run build')
    expect(plan.run).toContain('npm test')
    expect(manifest.scripts.dev).toBeString()
    expect(manifest.scripts.build).toBeString()
    expect(plan.preview?.check).toBeDefined()
  })
}
