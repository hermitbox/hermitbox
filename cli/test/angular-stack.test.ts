// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Angular prepares its component template, locked compiler and production build', () => {
  const plan = builtinTemplate('angular')
  expect(plan?.name).toBe('angular')
  if (!plan?.files) throw new Error('Missing Angular project')
  const manifest = JSON.parse(String(plan.files['package.json']))
  const lock = JSON.parse(String(plan.files['package-lock.json']))
  expect(lock.packages['node_modules/@angular/core'].version).toBe(
    manifest.dependencies['@angular/core'],
  )
  expect(lock.packages['node_modules/@angular/compiler-cli'].integrity).toMatch(
    /^sha512-/,
  )
  expect(plan.files['src/app.html']).toContain('Welcome to hermitbox')
  expect(plan.files['AGENTS.md']).toContain('npm run build')
  expect(plan.preview?.check).toBeDefined()
  expect(plan.run).toContain('npm test')
})
