// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Rails ships its controller and a checksummed bundle for both Linux architectures', () => {
  const plan = builtinTemplate('rails')
  expect(plan?.name).toBe('rails')
  if (!plan?.files) throw new Error('Missing Rails starter')
  const lock = String(plan.files['Gemfile.lock'])
  for (const architecture of ['x86_64-linux-musl', 'aarch64-linux-musl'])
    expect(lock).toContain(architecture)
  expect(lock).toMatch(/railties \([\d.]+\) sha256=[a-f0-9]{64}/)
  expect(plan.files['app/controllers/greetings_controller.rb']).toContain(
    'ActionController::API',
  )
  expect(plan.files['AGENTS.md']).toContain('bundle exec')
  expect(plan.preview?.port).toBe(3000)
})
