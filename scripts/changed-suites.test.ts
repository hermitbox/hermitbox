// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * CI's choice of suites from the files a change touches (scripts/changed-suites.sh), and the
 * workflow wiring around it: only a worker branch's quick push and a pull request narrow the
 * suites, a narrowed job still reports success, and every other run takes everything.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')

function suites(files: string[] | null) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-changed-suites-'))
  try {
    const list = join(dir, 'files')
    const output = join(dir, 'output')
    if (files) writeFileSync(list, files.map((file) => `${file}\n`).join(''))
    writeFileSync(output, '')
    const run = Bun.spawnSync(['bash', join(root, 'scripts', 'changed-suites.sh'), list], {
      env: { ...process.env, GITHUB_OUTPUT: output },
    })
    expect(run.exitCode, run.stderr.toString()).toBe(0)
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    )
  } finally {
    rmSync(dir, { recursive: true })
  }
}

const both = { rust: 'true', workspaces: 'true' }
const rustOnly = { rust: 'true', workspaces: 'false' }
const workspacesOnly = { rust: 'false', workspaces: 'true' }

test('a change reaches the suites that read its files', () => {
  expect(suites(['control/src/registry.ts', 'edge/src/agent.ts', 'sdk/typescript/src/index.ts'])).toEqual(
    workspacesOnly,
  )
  expect(suites(['docs/vm.md', 'README.md'])).toEqual(workspacesOnly)
  expect(suites(['src/runtime/vm.rs', 'agent/src/kernels.rs', 'tests/vm.rs', 'Cargo.lock'])).toEqual(rustOnly)
  expect(suites(['src/main.rs', 'control/src/main.ts'])).toEqual(both)
})

test('files either side reads, and files nobody named, reach both', () => {
  for (const file of [
    'Cargo.toml',
    'rust-toolchain.toml',
    'agent/openapi.json',
    'openapi/public.json',
    'cli/src/main.ts',
    'deploy/install.sh',
    'templates/vm-tools/image-inputs.json',
    'scripts/setup-bpf-toolchain.sh',
    '.github/workflows/ci.yml',
    'package.json',
    'bun.lock',
    'Dockerfile',
    'something-new/file',
  ]) {
    expect(suites([file]), file).toEqual(both)
    expect(suites(['docs/vm.md', file]), file).toEqual(both)
    expect(suites(['src/main.rs', file]), file).toEqual(both)
  }
})

test('no list of files, or an empty one, reaches both', () => {
  expect(suites(null)).toEqual(both)
  expect(suites([])).toEqual(both)
})

type Step = { id?: string; name?: string; if?: string; run?: string }
type Job = { if?: string; needs?: string | string[]; outputs?: Record<string, string>; steps: Step[] }
const ci = Bun.YAML.parse(readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')) as {
  jobs: Record<string, Job>
}

test('only a quick worker push and a pull request read the changed files', () => {
  const { changes } = ci.jobs
  const files = changes.steps.find(({ id }) => id === 'files')
  expect(files?.if).toBe("steps.scope.outputs.scope == 'quick' || github.event_name == 'pull_request'")
  // A moved file counts at both its paths, so moving one out of a suite's reach still reaches it.
  expect(files?.run).toContain('git diff --no-renames --name-only')
  const chosen = changes.steps.find(({ id }) => id === 'suites')
  expect(chosen?.run).toContain('scripts/changed-suites.sh')
  // Skipped, the file step leaves no list, and no list reaches both: every other run takes all.
  expect(changes.outputs?.rust).toBe('${{ steps.suites.outputs.rust }}')
  expect(changes.outputs?.workspaces).toBe('${{ steps.suites.outputs.workspaces }}')
})

test('a narrowed job still runs and reports, so the aggregate never sees it skipped', () => {
  for (const name of ['test', 'kernels', 'supply-chain', 'control']) {
    const job = ci.jobs[name]
    expect(job.if, name).not.toContain('outputs.rust')
    expect(job.if, name).not.toContain('outputs.workspaces')
  }
  const gated = (job: string, output: string) =>
    ci.jobs[job].steps.filter((step) => step.if?.includes(`needs.changes.outputs.${output} == 'true'`))
  expect(gated('test', 'rust').length).toBeGreaterThan(10)
  expect(gated('kernels', 'rust').length).toBeGreaterThan(0)
  expect(gated('supply-chain', 'rust').length).toBeGreaterThan(0)
  expect(gated('control', 'workspaces').length).toBeGreaterThan(0)
  // cargo test itself never runs for a change outside the Rust suites.
  const cargoTest = ci.jobs.test.steps.find((step) => step.run?.includes('cargo test --locked --no-fail-fast'))
  expect(cargoTest?.if).toContain("needs.changes.outputs.rust == 'true'")
})
