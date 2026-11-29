// SPDX-License-Identifier: AGPL-3.0-only
/** pgvector extends the fork-local release PostgreSQL using verified platform packages. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('the vector SQL starter installs both the database and matching extension', () => {
  const plan = builtinTemplate('pgvector')
  expect(plan?.name).toBe('pgvector')
  if (!plan?.files) throw new Error('Missing pgvector project')
  const packages = JSON.parse(plan.files['.hermitbox/services/pgvector.json'])
  for (const arch of ['amd64', 'arm64'])
    expect(packages[arch][0].sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(plan.files['query.sql']).toContain('<->')
  expect(plan.start).toContain('start.cjs')
  expect(plan.preview?.port).toBe(3000)
})
