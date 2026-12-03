// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { agents } from 'hermitbox/coding-agents'
import { CODING_AGENT_GROUPS } from '../e2e/coding-agents-runner.ts'

test('every coding agent in the catalog is covered by a sharded E2E group', () => {
  const flat = CODING_AGENT_GROUPS.flat()
  const keys = flat.map((entry) => `${entry.name}:${entry.tier}`)
  expect(new Set(keys).size).toBe(keys.length)

  const containerNames = flat
    .filter((entry) => entry.tier === 'container')
    .map((entry) => entry.name)
    .sort()
  expect(containerNames).toEqual([...agents.keys()].sort())
  expect(keys).toContain('codex:process')
  expect(CODING_AGENT_GROUPS).toHaveLength(4)
})
