// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise the merge proof against synthetic Actions API responses. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = { id?: string; run?: string }
const workflow = Bun.YAML.parse(await Bun.file(new URL('../.github/workflows/proof.yml', import.meta.url)).text())
const step: Step = workflow.jobs.proof.steps.find((s: Step) => s.id === 'proof')
const repository = { full_name: 'fixture/project' }
const head = 'a'.repeat(40)
const older = 'b'.repeat(40)
const files = ['ci', 'any-host', 'engines', 'any-host-vm']
let id = 0
const run = (file: string, over: Record<string, unknown> = {}) => ({
  id: ++id,
  path: `.github/workflows/${file}.yml`,
  event: 'workflow_dispatch',
  head_sha: head,
  status: 'completed',
  conclusion: 'success',
  repository,
  head_repository: repository,
  ...over,
})
const green = () => files.map((file) => run(file))

function proof(runs: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-proof-'))
  try {
    const output = join(dir, 'output')
    const calls = join(dir, 'calls')
    const payload = join(dir, 'event.json')
    writeFileSync(output, '')
    writeFileSync(calls, '')
    writeFileSync(payload, JSON.stringify({ workflow_run: { head_sha: head } }))
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\nprintf "%s\\n" "$RUNS"\n', {
      mode: 0o700,
    })
    const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step.run ?? ''], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin:/opt/homebrew/bin`,
        CALLS: calls,
        RUNS: JSON.stringify({ workflow_runs: runs }),
        GITHUB_EVENT_PATH: payload,
        GITHUB_REPOSITORY: repository.full_name,
        GITHUB_OUTPUT: output,
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const args = readFileSync(calls, 'utf8').trim().split('\n')
    expect(args).toContain(`repos/${repository.full_name}/statuses/${head}`)
    expect(args).toContain('context=proof')
    return readFileSync(output, 'utf8').trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a head is proven only when all four dispatched workflows passed on it', () => {
  expect(proof(green())).toBe('state=success')
})

test('a missing, running or foreign workflow leaves the head unproven', () => {
  const cases = [
    green().slice(1),
    [...green().slice(1), run('ci', { status: 'in_progress', conclusion: null })],
    [...green().slice(1), run('ci', { head_sha: older })],
    [...green().slice(1), run('ci', { event: 'push' })],
    [...green().slice(1), run('ci', { head_repository: { full_name: 'another/project' } })],
  ]
  for (const runs of cases) expect(proof(runs), JSON.stringify(runs.at(-1))).toBe('state=pending')
})

test('a failed workflow fails the proof, and its newest dispatch decides', () => {
  expect(proof([...green().slice(1), run('ci', { conclusion: 'failure' })])).toBe('state=failure')
  expect(proof([...green(), run('ci', { conclusion: 'cancelled' })])).toBe('state=failure')
  expect(proof([run('ci', { conclusion: 'failure' }), ...green()])).toBe('state=success')
})
