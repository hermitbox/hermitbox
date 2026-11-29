// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['express', 'hono', 'fastify']) {
  test(`${name} prepares a locked backend project for a ready development preview`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error(`Missing backend project: ${name}`)
    const manifest = JSON.parse(String(plan.files['package.json']))
    const lock = JSON.parse(String(plan.files['package-lock.json']))
    expect(plan.from).toMatch(/@sha256:[a-f0-9]{64}$/)
    expect(plan.files['app.mjs']).toBeString()
    expect(plan.files['AGENTS.md']).toContain('npm run build')
    expect(manifest.dependencies[name]).toMatch(/^\d+\.\d+\.\d+$/)
    expect(lock.packages[`node_modules/${name}`].version).toBe(
      manifest.dependencies[name],
    )
    expect(lock.packages[`node_modules/${name}`].integrity).toMatch(/^sha512-/)
    expect(manifest.scripts.dev).toContain('--watch')
    expect(manifest.scripts.test).toBeString()
    expect(manifest.scripts.build).toBeString()
    expect(plan.run).toContain('npm test')
    expect(plan.preview?.check).toBeDefined()
    expect(plan.start).toBeString()
  })
}
