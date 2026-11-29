// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('SolidStart ships its server-rendered project and locked production adapter', () => {
  const plan = builtinTemplate('solidstart')
  expect(plan?.name).toBe('solidstart')
  if (!plan?.files) throw new Error('Missing SolidStart project')
  const manifest = JSON.parse(String(plan.files['package.json']))
  const lock = JSON.parse(String(plan.files['package-lock.json']))
  expect(lock.packages['node_modules/@solidjs/start'].version).toBe(
    manifest.dependencies['@solidjs/start'],
  )
  expect(lock.packages['node_modules/nitro'].integrity).toMatch(/^sha512-/)
  expect(plan.files['src/app.jsx']).toContain('Welcome to hermitbox')
  expect(plan.files['AGENTS.md']).toContain('npm run build')
  expect(plan.run).toContain('npm test')
  expect(plan.preview?.check).toBeDefined()
})
