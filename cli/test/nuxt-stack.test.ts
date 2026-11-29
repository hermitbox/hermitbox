// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Nuxt ships its application, integrity-locked framework and production check', () => {
  const plan = builtinTemplate('nuxt')
  expect(plan?.name).toBe('nuxt')
  if (!plan?.files) throw new Error('Missing Nuxt project')
  const manifest = JSON.parse(String(plan.files['package.json']))
  const lock = JSON.parse(String(plan.files['package-lock.json']))
  expect(lock.packages['node_modules/nuxt'].version).toBe(
    manifest.dependencies.nuxt,
  )
  expect(lock.packages['node_modules/nuxt'].integrity).toMatch(/^sha512-/)
  expect(plan.files['app/app.vue']).toContain('Welcome to hermitbox')
  expect(plan.files['AGENTS.md']).toContain('npm run build')
  expect(plan.run).toContain('npm test')
  expect(plan.start).toBeTruthy()
  expect(plan.preview?.check).toBeDefined()
})
