// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The `check` aggregate in ci.yml, run on synthetic job results for each kind of run: which jobs it
 * must see succeed, which it may see skipped, and which suite answers from `changes` it accepts.
 */
import { expect, test } from 'bun:test'

type Job = { if?: string; needs?: string[]; steps?: { env?: { NEEDS?: string }; run: string }[] }
const file = Bun.file(new URL('../.github/workflows/ci.yml', import.meta.url))
const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Job> }
const check = jobs.check as Required<Job>
const step = check.steps.find((step) => step.env?.NEEDS === '${{ toJSON(needs) }}')
if (!step) throw new Error('Missing aggregate step that reads job results')

const checked = "needs.changes.outputs.code == 'true' && needs.changes.outputs.scope != 'none'"
const full = "needs.changes.outputs.code == 'true' && needs.changes.outputs.scope == 'full'"
const acceptance =
  "needs.changes.outputs.code == 'true' && (needs.changes.outputs.scope == 'full' || " +
  "needs.changes.outputs.scope == 'release' || " +
  "needs.changes.outputs.scope == 'proof' && needs.changes.outputs.acceptance == 'true')"
// Each job's own condition, which the aggregate's list of expected jobs follows.
const conditions: Record<string, string | undefined> = {
  changes: undefined,
  subject: undefined,
  test: checked,
  kernels: checked,
  'supply-chain': checked,
  control: checked,
  acceptance,
  image: `${full} && (github.event_name == 'pull_request' || github.event_name == 'merge_group')`,
}

type Run = {
  name: string
  event: string
  code: string
  scope: string
  rust?: string
  workspaces?: string
  acceptance?: string
  release?: string
  eligible: string[]
}
const always = ['changes', 'subject']
const suites = ['test', 'kernels', 'supply-chain', 'control']
const runs: Run[] = [
  { name: 'full pull request', event: 'pull_request', code: 'true', scope: 'full', eligible: [...always, ...suites, 'acceptance', 'image'] },
  { name: 'merge group', event: 'merge_group', code: 'true', scope: 'full', eligible: [...always, ...suites, 'acceptance', 'image'] },
  { name: 'full push', event: 'push', code: 'true', scope: 'full', eligible: [...always, ...suites, 'acceptance'] },
  { name: 'dispatch', event: 'workflow_dispatch', code: 'true', scope: 'full', eligible: [...always, ...suites, 'acceptance'] },
  { name: 'schedule', event: 'schedule', code: 'true', scope: 'full', eligible: [...always, ...suites, 'acceptance'] },
  { name: 'quick worker push', event: 'push', code: 'true', scope: 'quick', rust: 'false', eligible: [...always, ...suites] },
  { name: 'worker proof', event: 'workflow_dispatch', code: 'true', scope: 'proof', eligible: [...always, ...suites, 'acceptance'] },
  { name: 'worker proof outside acceptance', event: 'workflow_dispatch', code: 'true', scope: 'proof', rust: 'false', acceptance: 'false', eligible: [...always, ...suites] },
  // A proof or a push to main that only raises the version: every job but the arm64 image, with
  // Acceptance building alone.
  { name: 'version-only proof', event: 'workflow_dispatch', code: 'true', scope: 'release', rust: 'false', acceptance: 'false', release: 'true', eligible: [...always, ...suites, 'acceptance'] },
  { name: 'version-only push', event: 'push', code: 'true', scope: 'release', rust: 'false', acceptance: 'false', release: 'true', eligible: [...always, ...suites, 'acceptance'] },
  { name: 'worker pull request', event: 'pull_request', code: 'true', scope: 'none', rust: 'false', workspaces: 'false', eligible: always },
  { name: 'docs-only pull request', event: 'pull_request', code: 'false', scope: 'full', rust: 'false', eligible: always },
]

function aggregate(run: Run, results: Record<string, string>): { passes: boolean; stderr: string } {
  // GitHub exposes only the job's direct dependencies in the needs context.
  const needs = Object.fromEntries(
    check.needs.map((name) => {
      const result = results[name] ?? (run.eligible.includes(name) ? 'success' : 'skipped')
      if (name !== 'changes') return [name, { result, outputs: {} }]
      const { code, scope, rust = 'true', workspaces = 'true', acceptance = 'true', release = 'false' } = run
      const outputs = { code, scope, rust, workspaces, acceptance, release }
      return [name, { result, outputs: result === 'success' ? outputs : {} }]
    }),
  )
  const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', step.run], {
    env: { ...process.env, NEEDS: JSON.stringify(needs), EVENT: run.event },
  })
  return { passes: result.exitCode === 0, stderr: result.stderr.toString() }
}

test('the aggregate always runs and knows every job it waits for', () => {
  expect(check.if).toBe('always()')
  expect([...check.needs].sort()).toEqual(Object.keys(conditions).sort())
  for (const [name, condition] of Object.entries(conditions)) expect(jobs[name]?.if, name).toBe(condition)
})

for (const run of runs) {
  test(`${run.name}: passes with its jobs run and the rest skipped`, () => {
    const { passes, stderr } = aggregate(run, {})
    expect(passes, stderr).toBe(true)
  })

  test(`${run.name}: fails when a job it needs is skipped, failed or cancelled`, () => {
    for (const name of run.eligible) {
      for (const result of ['skipped', 'failure', 'cancelled']) {
        const { passes, stderr } = aggregate(run, { [name]: result })
        expect(passes, `${name} ${result}`).toBe(false)
        expect(stderr, `${name} ${result}`).toContain(`${name}: ${result}`)
      }
    }
  })

  test(`${run.name}: accepts a job it doesn't need succeeding, never failing`, () => {
    for (const name of check.needs.filter((name) => !run.eligible.includes(name))) {
      expect(aggregate(run, { [name]: 'success' }).passes, name).toBe(true)
      expect(aggregate(run, { [name]: 'failure' }).passes, name).toBe(false)
    }
  })
}

const byName = (name: string) => runs.find((run) => run.name === name) as Run
const suiteCases = [
  ['full push', { rust: 'false' }, false],
  ['full push', { workspaces: 'false' }, false],
  ['full push', { acceptance: 'false' }, false],
  ['schedule', { acceptance: '' }, false],
  ['dispatch', { rust: '' }, false],
  ['merge group', { workspaces: 'false' }, false],
  ['full pull request', { rust: 'false' }, true],
  ['full pull request', { workspaces: '' }, false],
  ['quick worker push', { rust: 'false', workspaces: 'true' }, true],
  ['quick worker push', { workspaces: '' }, false],
  ['quick worker push', { acceptance: '' }, false],
  ['worker proof', { rust: 'false', workspaces: 'false' }, true],
  ['worker proof', { workspaces: '' }, false],
  ['worker proof', { acceptance: '' }, false],
  ['worker proof outside acceptance', { workspaces: 'false' }, true],
  ['worker pull request', { rust: '', workspaces: '' }, true],
  ['docs-only pull request', { rust: '', workspaces: '' }, true],
  // A version alone never drops the workspaces' checks, and its scope comes with its answer.
  ['version-only push', { workspaces: 'false' }, false],
  ['version-only push', { release: 'false' }, false],
  ['version-only proof', { workspaces: '' }, false],
  ['version-only proof', { rust: 'true', acceptance: 'true' }, true],
] as const

for (const [name, change, passes] of suiteCases) {
  test(`${name} with suites ${JSON.stringify(change)} ${passes ? 'passes' : 'fails'}`, () => {
    const { passes: passed, stderr } = aggregate({ ...byName(name), ...change }, {})
    expect(passed, stderr).toBe(passes)
  })
}
