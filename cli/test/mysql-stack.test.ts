// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('MySQL ships a native database, an editable query and a fork-local preview', () => {
  const plan = builtinTemplate('mysql')
  expect(plan?.name).toBe('mysql')
  if (!plan?.files) throw new Error('Missing MySQL project')
  expect(plan.from).toMatch(/library\/mysql:.*@sha256:[a-f0-9]{64}$/)
  expect(plan.files['database.py']).toContain('--skip-networking')
  expect(plan.files['query.sql']).toContain('FROM inventory')
  expect(plan.files['AGENTS.md']).toContain('mysql --no-defaults')
  expect(plan.preview?.port).toBe(8000)
})
