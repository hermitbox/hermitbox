// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Laravel ships a locked PHP API, a verified Composer release and a ready preview', () => {
  const plan = builtinTemplate('laravel')
  expect(plan?.name).toBe('laravel')
  if (!plan?.files) throw new Error('Missing Laravel starter')
  const manifest = JSON.parse(String(plan.files['composer.json']))
  const lock = JSON.parse(String(plan.files['composer.lock']))
  const framework = lock.packages.find(
    (pkg: { name: string }) => pkg.name === 'laravel/framework',
  )
  expect(framework.version.replace(/^v/, '')).toBe(
    manifest.require['laravel/framework'],
  )
  expect(framework.source.reference).toMatch(/^[a-f0-9]{40}$/)
  expect(plan.files['install-composer.php']).toMatch(/'[a-f0-9]{64}'/)
  expect(plan.files['app/Http/Controllers/GreetingController.php']).toContain(
    'Welcome to hermitbox',
  )
  expect(plan.files['AGENTS.md']).toContain('php artisan')
  expect(plan.preview?.port).toBe(3000)
})
