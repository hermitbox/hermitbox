// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Expo web ships its React Native entry, locked Metro packages and production export', () => {
  const plan = builtinTemplate('expo-web')
  expect(plan?.name).toBe('expo-web')
  if (!plan?.files) throw new Error('Missing Expo web project')
  const manifest = JSON.parse(String(plan.files['package.json']))
  const lock = JSON.parse(String(plan.files['package-lock.json']))
  expect(lock.packages['node_modules/expo'].version).toBe(
    manifest.dependencies.expo,
  )
  expect(lock.packages['node_modules/react-native-web'].integrity).toMatch(
    /^sha512-/,
  )
  expect(plan.files['App.jsx']).toContain('Welcome to hermitbox')
  expect(plan.files['AGENTS.md']).toContain('npm run build')
  expect(plan.run).toContain('npm test')
  expect(plan.preview?.check).toBeDefined()
})
