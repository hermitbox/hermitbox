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

const flat = (text?: string) => (text ?? '').replace(/\s+/g, ' ').trim()
const notClosed = "github.event_name != 'pull_request' || github.event.action != 'closed'"
const checked =
  "needs.changes.outputs.superseded != 'true' && needs.changes.outputs.code == 'true' && needs.changes.outputs.scope != 'none'"

const conditions: Record<string, string> = {
  changes: notClosed,
  subject: notClosed,
  test: checked,
  'host-tests': `${checked} && needs.changes.outputs.rust == 'true'`,
  gvisor: `${checked} && needs.changes.outputs.scope != 'quick' && (needs.changes.outputs.gvisor == 'true' || needs.changes.outputs.full_matrix == 'true')`,
  kernels: `${checked} && needs.changes.outputs.rust == 'true'`,
  'supply-chain': `${checked} && needs.changes.outputs.rust == 'true'`,
  control: `${checked} && needs.changes.outputs.workspaces == 'true'`,
  acceptance:
    "needs.changes.outputs.superseded != 'true' && needs.changes.outputs.code == 'true' && (needs.changes.outputs.scope == 'release' || ((needs.changes.outputs.scope == 'full' || needs.changes.outputs.scope == 'proof') && needs.changes.outputs.acceptance == 'true'))",
}

type Run = {
  name: string
  event: string
  code: string
  scope: string
  rust?: string
  gvisor?: string
  workspaces?: string
  acceptance?: string
  release?: string
  full_matrix?: string
  eligible: string[]
}
const always = ['changes', 'subject']
const rustJobs = ['host-tests', 'kernels', 'supply-chain']
const runs: Run[] = [
  {
    name: 'full-matrix nightly or schedule',
    event: 'schedule',
    code: 'true',
    scope: 'full',
    gvisor: 'true',
    full_matrix: 'true',
    eligible: [...always, 'test', ...rustJobs, 'gvisor', 'control', 'acceptance'],
  },
  {
    name: 'narrowed Rust push to main',
    event: 'push',
    code: 'true',
    scope: 'full',
    rust: 'true',
    gvisor: 'false',
    workspaces: 'false',
    acceptance: 'true',
    full_matrix: 'false',
    eligible: [...always, 'test', ...rustJobs, 'acceptance'],
  },
  {
    name: 'narrowed gVisor push to main',
    event: 'push',
    code: 'true',
    scope: 'full',
    rust: 'true',
    gvisor: 'true',
    workspaces: 'false',
    acceptance: 'true',
    full_matrix: 'false',
    eligible: [...always, 'test', ...rustJobs, 'gvisor', 'acceptance'],
  },
  {
    name: 'narrowed TypeScript push to main',
    event: 'push',
    code: 'true',
    scope: 'full',
    rust: 'false',
    gvisor: 'false',
    workspaces: 'true',
    acceptance: 'true',
    full_matrix: 'false',
    eligible: [...always, 'test', 'control', 'acceptance'],
  },
  {
    name: 'narrowed docs-only push to main',
    event: 'push',
    code: 'true',
    scope: 'full',
    rust: 'false',
    gvisor: 'false',
    workspaces: 'true',
    acceptance: 'false',
    full_matrix: 'false',
    eligible: [...always, 'test', 'control'],
  },
  {
    name: 'same-repo PR (quick scope)',
    event: 'pull_request',
    code: 'true',
    scope: 'quick',
    rust: 'true',
    gvisor: 'true',
    workspaces: 'true',
    acceptance: 'true',
    full_matrix: 'false',
    eligible: [...always, 'test', ...rustJobs, 'control'],
  },
  {
    name: 'fork PR (full scope)',
    event: 'pull_request',
    code: 'true',
    scope: 'full',
    rust: 'true',
    gvisor: 'false',
    workspaces: 'true',
    acceptance: 'true',
    full_matrix: 'false',
    eligible: [...always, 'test', ...rustJobs, 'control', 'acceptance'],
  },
  {
    name: 'worker proof outside acceptance',
    event: 'workflow_dispatch',
    code: 'true',
    scope: 'proof',
    rust: 'false',
    gvisor: 'false',
    workspaces: 'true',
    acceptance: 'false',
    full_matrix: 'false',
    eligible: [...always, 'test', 'control'],
  },
  {
    name: 'version-only push',
    event: 'push',
    code: 'true',
    scope: 'release',
    rust: 'false',
    gvisor: 'false',
    workspaces: 'true',
    acceptance: 'false',
    release: 'true',
    full_matrix: 'false',
    eligible: [...always, 'test', 'control', 'acceptance'],
  },
  {
    name: 'worker pull request',
    event: 'pull_request',
    code: 'true',
    scope: 'none',
    rust: 'false',
    gvisor: 'false',
    workspaces: 'false',
    acceptance: 'false',
    full_matrix: 'false',
    eligible: always,
  },
  {
    name: 'docs-only pull request',
    event: 'pull_request',
    code: 'false',
    scope: 'quick',
    rust: 'false',
    gvisor: 'false',
    workspaces: 'false',
    acceptance: 'false',
    full_matrix: 'false',
    eligible: always,
  },
]

function aggregate(run: Run, results: Record<string, string>): { passes: boolean; stderr: string } {
  const needs = Object.fromEntries(
    check.needs.map((name) => {
      const result = results[name] ?? (run.eligible.includes(name) ? 'success' : 'skipped')
      if (name !== 'changes') return [name, { result, outputs: {} }]
      const {
        code,
        scope,
        rust = 'true',
        gvisor = 'false',
        workspaces = 'true',
        acceptance = 'true',
        release = 'false',
        full_matrix = 'false',
      } = run
      const outputs = { code, scope, rust, gvisor, workspaces, acceptance, release, full_matrix }
      return [name, { result, outputs: result === 'success' ? outputs : {} }]
    }),
  )
  const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', step.run], {
    env: { ...process.env, NEEDS: JSON.stringify(needs), EVENT: run.event },
  })
  return { passes: result.exitCode === 0, stderr: result.stderr.toString() }
}

test('the aggregate knows every job it waits for and matches each job condition', () => {
  expect(flat(check.if)).toBe(`always() && !cancelled() && (${notClosed})`)
  expect([...check.needs].sort()).toEqual(Object.keys(conditions).sort())
  for (const [name, condition] of Object.entries(conditions)) expect(flat(jobs[name]?.if), name).toBe(condition)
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

  test(`${run.name}: accepts a job it does not need succeeding, never failing`, () => {
    for (const name of check.needs.filter((name) => !run.eligible.includes(name))) {
      expect(aggregate(run, { [name]: 'success' }).passes, name).toBe(true)
      expect(aggregate(run, { [name]: 'failure' }).passes, name).toBe(false)
    }
  })
}

const byName = (name: string) => runs.find((run) => run.name === name) as Run
const suiteCases = [
  ['full-matrix nightly or schedule', { rust: 'false' }, false],
  ['full-matrix nightly or schedule', { gvisor: 'false' }, false],
  ['full-matrix nightly or schedule', { workspaces: 'false' }, false],
  ['full-matrix nightly or schedule', { acceptance: 'false' }, false],
  ['narrowed Rust push to main', { workspaces: '' }, false],
  ['narrowed TypeScript push to main', { gvisor: '' }, false],
  ['same-repo PR (quick scope)', { rust: '' }, false],
  ['version-only push', { workspaces: 'false' }, false],
  ['version-only push', { release: 'false' }, false],
  ['worker pull request', { rust: '', workspaces: '', gvisor: '' }, true],
  ['docs-only pull request', { rust: '', workspaces: '', gvisor: '' }, true],
] as const

for (const [name, change, passes] of suiteCases) {
  test(`${name} with suites ${JSON.stringify(change)} ${passes ? 'passes' : 'fails'}`, () => {
    const { passes: passed, stderr } = aggregate({ ...byName(name), ...change }, {})
    expect(passed, stderr).toBe(passes)
  })
}
