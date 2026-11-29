// SPDX-License-Identifier: AGPL-3.0-only
/** Runtime and database projects expose a working sample without external services. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['node', 'postgres', 'redis']) {
  test(`${name} includes a fork-local project, a readiness probe and runnable tests`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing server starter')
    expect(plan.from).toMatch(/node:.+@sha256:[0-9a-f]{64}$/)
    expect(plan.files['AGENTS.md']).toContain('node --test')
    expect(plan.files['app.mjs']).toBeString()
    expect(plan.preview?.port).toBe(3000)
    if (name === 'node') {
      expect(plan.run).toEqual(['node --test'])
      expect(plan.units).toBeUndefined()
    } else {
      expect(
        plan.env?.[name === 'postgres' ? 'DATABASE_URL' : 'REDIS_URL'],
      ).toContain('127.0.0.1')
      expect(plan.start).toContain('/.hermitbox/services/start')
    }
  })
}
