// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('React Router ships its route modules, locked framework and production build test', () => {
  const plan = builtinTemplate('react-router')
  expect(plan?.name).toBe('react-router')
  if (!plan?.files) throw new Error('Missing React Router project')
  const manifest = JSON.parse(String(plan.files['package.json']))
  const lock = JSON.parse(String(plan.files['package-lock.json']))
  expect(lock.packages['node_modules/react-router'].version).toBe(
    manifest.dependencies['react-router'],
  )
  expect(lock.packages['node_modules/react-router'].integrity).toMatch(
    /^sha512-/,
  )
  expect(plan.files['app/routes/home.jsx']).toContain('Welcome to hermitbox')
  expect(plan.files['AGENTS.md']).toContain('npm run build')
  expect(plan.preview?.check).toBeDefined()
  expect(plan.run).toContain('npm test')
})
