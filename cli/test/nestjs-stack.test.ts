// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('NestJS ships a locked TypeScript controller, production build and watched preview', () => {
  const plan = builtinTemplate('nestjs')
  expect(plan?.name).toBe('nestjs')
  if (!plan?.files) throw new Error('Missing NestJS project')
  const manifest = JSON.parse(String(plan.files['package.json']))
  const lock = JSON.parse(String(plan.files['package-lock.json']))
  for (const pkg of [
    '@nestjs/common',
    '@nestjs/core',
    '@nestjs/platform-express',
  ]) {
    expect(lock.packages[`node_modules/${pkg}`].version).toBe(
      manifest.dependencies[pkg],
    )
    expect(lock.packages[`node_modules/${pkg}`].integrity).toMatch(/^sha512-/)
  }
  expect(plan.files['src/app.controller.ts']).toContain('@Controller()')
  expect(plan.files['AGENTS.md']).toContain('npm run build')
  expect(manifest.scripts.dev).toContain('--watch')
  // Without ps in the image, a restart stops only a shell and leaves the old server on the port.
  expect(manifest.scripts.dev).toContain('--no-shell')
  expect(plan.run).toContain('npm test')
  expect(plan.preview?.port).toBe(3000)
})
