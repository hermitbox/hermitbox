// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Guardrail tests for scripts/e2e-suites.ts: every `.e2e.test.ts` file on disk must be classified
 * into CORE_E2E, EXTENDED_STACK_E2E, CODING_AGENT_E2E, or DEDICATED_E2E so no new test is ever
 * silently skipped, and LPT sharding must partition every selected file with no overlap or loss.
 */
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CODING_AGENT_E2E,
  CORE_E2E,
  DEDICATED_E2E,
  EXTENDED_STACK_E2E,
  selectE2eFiles,
  shardFiles,
  shardRequirements,
} from './e2e-suites.ts'

const root = join(import.meta.dir, '..')

test('every .e2e.test.ts file in control/e2e and cli/e2e is classified exactly once', () => {
  const onDisk = ['control/e2e', 'cli/e2e']
    .flatMap((dir) =>
      readdirSync(join(root, dir))
        .filter((name) => name.endsWith('.e2e.test.ts'))
        .map((name) => `${dir}/${name}`),
    )
    .sort()
  const classified = [
    ...CORE_E2E,
    ...EXTENDED_STACK_E2E,
    ...CODING_AGENT_E2E,
    ...DEDICATED_E2E,
  ]
  expect(new Set(classified).size).toBe(classified.length)
  expect([...classified].sort()).toEqual(onDisk)
})

test('core mode selects platform + representative stacks, plus touched extended stacks or coding agents', () => {
  const base = selectE2eFiles('core', ['src/main.rs'])
  expect(base).toEqual([...CORE_E2E].sort())
  expect(base).not.toContain('control/e2e/stack-phoenix.e2e.test.ts')
  expect(base).not.toContain('cli/e2e/coding-agents-1.e2e.test.ts')

  const phoenix = selectE2eFiles('core', ['templates/stacks/phoenix/mix.exs'])
  expect(phoenix).toContain('control/e2e/stack-phoenix.e2e.test.ts')
  expect(phoenix).not.toContain('control/e2e/stack-rails.e2e.test.ts')

  const shared = selectE2eFiles('core', ['templates/stacks/projects.ts'])
  for (const suite of EXTENDED_STACK_E2E) expect(shared).toContain(suite)

  const agents = selectE2eFiles('core', ['templates/coding-agents/images.json'])
  for (const suite of CODING_AGENT_E2E) expect(agents).toContain(suite)

  const full = selectE2eFiles('full')
  expect(full).toEqual(
    [...CORE_E2E, ...EXTENDED_STACK_E2E, ...CODING_AGENT_E2E].sort(),
  )
})

test('sharding partitions selected files completely and balances load by recorded timings', () => {
  const timings = (
    JSON.parse(readFileSync(join(root, '.github/e2e-timings.json'), 'utf8')) as {
      files: Record<string, number>
    }
  ).files
  for (const [mode, total] of [
    ['core', 3],
    ['full', 6],
  ] as const) {
    const all = selectE2eFiles(mode)
    const shards = Array.from({ length: total }, (_, idx) =>
      shardFiles(all, timings, idx + 1, total),
    )
    const flattened = shards.flat()
    expect(new Set(flattened).size).toBe(flattened.length)
    expect(flattened.sort()).toEqual(all)
    // Only one shard needs Rust or OpenOrange.
    const reqs = shards.map(shardRequirements)
    expect(reqs.filter((r) => r.needsRust)).toHaveLength(1)
    expect(reqs.filter((r) => r.needsOpenOrange)).toHaveLength(1)
  }
})

test('every sharded E2E file referencing a shared template image or host Python declares it', () => {
  const templateImageRef =
    /alpine:hermitbox-(browser|desktop|native-tools|rclone-tools|python-interpreter|node-interpreter)/
  for (const file of [
    ...CORE_E2E,
    ...EXTENDED_STACK_E2E,
    ...CODING_AGENT_E2E,
  ]) {
    const body = readFileSync(join(root, file), 'utf8')
    const reqs = shardRequirements([file])
    if (templateImageRef.test(body)) {
      expect(reqs.needsTemplateImages, file).toBe(true)
    }
    if (body.includes('HERMITBOX_PYTHON')) {
      expect(reqs.needsPython, file).toBe(true)
    }
  }
})
