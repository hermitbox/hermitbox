// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise cleanup through the actual stack acceptance entry without sharing its mocked deployment. */
import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('stack acceptance reports the project failure and runs deployment cleanup independently', () => {
  const child = Bun.spawnSync([
    process.execPath,
    'test',
    '--preload',
    join(import.meta.dir, 'stack-teardown-fixture.ts'),
    join(import.meta.dir, '../e2e/stack-local-model.e2e.test.ts'),
  ])
  const output = child.stderr.toString()
  expect(child.exitCode).toBe(1)
  expect(output).toContain('error: Fixture preview failed')
  expect(output).toContain('error: Fixture deployment cleanup failed')
})
