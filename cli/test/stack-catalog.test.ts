// SPDX-License-Identifier: AGPL-3.0-only
/** Released stack names select runnable, reproducible projects in both the CLI and sandbox API. */
import { expect, test } from 'bun:test'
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
