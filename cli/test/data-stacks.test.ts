// SPDX-License-Identifier: AGPL-3.0-only
/** A prepared, fork-local database powers a real query preview in each data project. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['sqlite', 'duckdb']) {
  test(`${name} includes a seeded database, editable SQL and a ready preview`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing data starter')
    expect(plan.from).toMatch(/python:.+@sha256:[0-9a-f]{64}$/)
    expect(plan.files['AGENTS.md']).toContain('query.sql')
    expect(plan.files['query.sql']).toContain('SELECT')
    expect(plan.files['database.py']).toContain(name)
    expect(plan.files['test_app.py']).toBeString()
    expect(plan.run?.join('\n')).toContain('app.py init')
    expect(plan.preview?.port).toBe(8000)
    if (name === 'duckdb') {
      expect(plan.files['requirements.txt']).toMatch(
        /--hash=sha256:[a-f0-9]{64}/,
      )
      expect(plan.run?.join('\n')).toContain('--require-hashes')
    }
  })
}
