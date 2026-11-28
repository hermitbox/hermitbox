// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('MongoDB uses a pinned upstream image and an editable fork-local native query', () => {
  const plan = builtinTemplate('mongodb')
  expect(plan?.name).toBe('mongodb')
  if (!plan?.files) throw new Error('Missing MongoDB project')
  expect(plan.from).toMatch(/library\/mongo:.*@sha256:[a-f0-9]{64}$/)
  expect(plan.files['query.json']).toBeDefined()
  expect(plan.files['AGENTS.md']).toContain('mongosh')
  expect(plan.preview?.port).toBe(8000)
})
