// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Phoenix ships a locked Mix project, native code reload and a ready API preview', () => {
  const plan = builtinTemplate('phoenix')
  expect(plan?.name).toBe('phoenix')
  if (!plan?.files) throw new Error('Missing Phoenix starter')
  expect(plan.files['mix.lock']).toContain('{:hex, :phoenix, "1.8.17"')
  expect(plan.files['mix.exs']).toContain('{:bandit, "1.15.0"}')
  expect(plan.files['lib/hermitbox_web/endpoint.ex']).toContain(
    'Phoenix.CodeReloader',
  )
  expect(plan.files['lib/hermitbox_web/greeting_controller.ex']).toContain(
    'Welcome to hermitbox',
  )
  expect(plan.files['AGENTS.md']).toContain('mix test')
  expect(plan.files['rel/env.sh.eex']).toContain(
    'export RELEASE_DISTRIBUTION=none',
  )
  expect(plan.files['mix.exs']).toContain('cookie: ""')
  expect(plan.run).toContain('MIX_ENV=dev mix test')
  expect(plan.run).not.toContain('mix compile')
  expect(plan.preview?.port).toBe(3000)
})
