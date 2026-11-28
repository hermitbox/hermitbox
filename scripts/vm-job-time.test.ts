// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { MINUTE_S } from '../control/src/durations.ts'

test('VM inputs deadline covers the recorded full acceptance run', async () => {
  const file = Bun.file(new URL('../.github/workflows/any-host-vm.yml', import.meta.url))
  const { jobs } = Bun.YAML.parse(await file.text())

  // GitHub cancelled the job at its deadline even though every listed step passed.
  // Wall time includes runner setup, cache teardown and job finalization.
  const recordedSeconds = 1802
  const deadline = /^\$\{\{ inputs\.measure_hermitbox && (\d+) \|\| (\d+) \}\}$/.exec(jobs.inputs['timeout-minutes'])
  if (!deadline) throw new Error('Expected separate measurement and ordinary VM deadlines')
  const [, measured, ordinary] = deadline
  expect(Number(ordinary) * MINUTE_S).toBeGreaterThan(recordedSeconds)
  expect(Number(measured)).toBeGreaterThan(Number(ordinary))
})
