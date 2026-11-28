// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise release eligibility before checkout using synthetic event and Actions API responses. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = { id?: string; run?: string; uses?: string; with?: { ref?: string } }
type Job = {
  if: string
  needs?: string | string[]
  env?: { SHA?: string }
  environment?: string
  permissions?: Record<string, string>
  outputs?: { sha?: string }
  steps: Step[]
}
const workflow = Bun.YAML.parse(
  await Bun.file(new URL('../.github/workflows/release.yml', import.meta.url)).text(),
)
const jobs: Record<string, Job> = workflow.jobs
const repository = { full_name: 'fixture/project' }
const selected = 'a'.repeat(40)
const previous = 'b'.repeat(40)
const green = {
  path: '.github/workflows/ci.yml',
  event: 'push',
  head_branch: 'main',
  head_sha: selected,
  status: 'completed',
  conclusion: 'success',
  repository,
  head_repository: repository,
}
const checkout = (step: Step) => step.uses?.startsWith('actions/checkout@')
const version = jobs.version
const proof = version.steps.slice(0, version.steps.findIndex(checkout)).find((step) => step.id === 'proof')

function check(event: 'workflow_dispatch' | 'workflow_run', runs: (typeof green)[], ref = 'refs/heads/main') {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-check-'))
  try {
    const output = join(dir, 'output')
    const calls = join(dir, 'calls')
    const payload = join(dir, 'event.json')
    writeFileSync(output, '')
    writeFileSync(calls, '')
    writeFileSync(payload, JSON.stringify(event === 'workflow_run' ? { workflow_run: runs[0] } : { ref }))
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\nprintf "%s\\n" "$RUNS"\n', {
      mode: 0o700,
    })
    // With no eligible-commit check before checkout the runner proceeds with a successful empty step.
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', proof?.run ?? ''], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        CALLS: calls,
        RUNS: JSON.stringify({ workflow_runs: runs }),
        GITHUB_EVENT_NAME: event,
        GITHUB_EVENT_PATH: payload,
        GITHUB_REF: ref,
        GITHUB_SHA: event === 'workflow_dispatch' ? selected : previous,
        GITHUB_REPOSITORY: repository.full_name,
        GITHUB_OUTPUT: output,
      },
    })
    return {
      status: run.exitCode,
      output: readFileSync(output, 'utf8').trim(),
      args: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('manual release refuses a branch or tag outside main before checkout', () => {
  for (const ref of ['refs/heads/preview', 'refs/tags/main']) {
    const result = check('workflow_dispatch', [green], ref)
    expect(result.status, ref).not.toBe(0)
    expect(result.output).toBe('')
  }
})

test('manual release refuses absent, stale or ineligible CI evidence', () => {
  const candidates = [
    [],
    [{ ...green, head_sha: previous }],
    [{ ...green, conclusion: 'failure' }, green],
    [{ ...green, status: 'in_progress' }],
    [{ ...green, event: 'pull_request' }],
    [{ ...green, head_branch: 'preview' }],
    [{ ...green, path: '.github/workflows/docs.yml' }],
    [{ ...green, repository: { full_name: 'another/project' } }],
    [{ ...green, head_repository: { full_name: 'another/project' } }],
  ]
  for (const runs of candidates) {
    const result = check('workflow_dispatch', runs)
    expect(result.status, JSON.stringify(runs)).not.toBe(0)
    expect(result.output).toBe('')
  }
})

test('manual release selects the exact commit with successful main push CI', () => {
  const result = check('workflow_dispatch', [green])
  expect(result.status).toBe(0)
  expect(result.output).toBe(`sha=${selected}`)
  expect(result.args).toContain(`repos/${repository.full_name}/actions/workflows/ci.yml/runs`)
  for (const filter of ['branch=main', 'event=push', `head_sha=${selected}`])
    expect(result.args).toContain(filter)
})

test('automatic release selects the successful triggering CI commit', () => {
  expect(workflow.on.workflow_run).toEqual({ workflows: ['CI'], branches: ['main'], types: ['completed'] })
  const result = check('workflow_run', [green])
  expect(result.status).toBe(0)
  expect(result.output).toBe(`sha=${selected}`)
  expect(result.args).toEqual([])
  for (const wrong of [
    { conclusion: 'failure' },
    { event: 'workflow_dispatch' },
    { path: '.github/workflows/docs.yml' },
    { head_branch: 'preview' },
    { head_repository: { full_name: 'another/project' } },
  ]) {
    const rejected = check('workflow_run', [{ ...green, ...wrong }])
    expect(rejected.status).not.toBe(0)
    expect(rejected.output).toBe('')
  }
})

test('signing and publication take their checkout and tag target from the verified commit', () => {
  expect(version.permissions).toEqual({ actions: 'read', contents: 'read' })
  expect(version.environment).toBeUndefined()
  expect(version.steps.find(checkout)?.with?.ref).toBe('${{ steps.proof.outputs.sha }}')
  expect(version.outputs?.sha).toBe('${{ steps.proof.outputs.sha }}')
  const signingJobs = Object.entries(jobs).filter(([, job]) => job.environment === 'release')
  expect(signingJobs.map(([name]) => name)).toEqual(expect.arrayContaining(['arm64', 'release']))
  for (const [name, job] of signingJobs) {
    expect([job.needs].flat(), name).toContain('version')
    expect(job.if, name).toContain("github.ref == 'refs/heads/main'")
    expect(job.if, name).toContain("needs.version.outputs.new == 'true'")
    expect(job.if, name).toContain("needs.version.outputs.sha != ''")
    expect(job.steps.find(checkout)?.with?.ref, name).toBe('${{ env.SHA }}')
    expect(job.env?.SHA, name).toBe('${{ needs.version.outputs.sha }}')
  }
  expect(jobs.release.steps.find((step) => step.run?.includes('gh release create'))?.run).toContain(
    '--target "$SHA"',
  )
})

function versionStep(commits: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-version-'))
  try {
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
    }
    git('init', '-q')
    for (const version of commits) {
      writeFileSync(join(dir, 'Cargo.toml'), `[workspace.package]\nversion = "${version}"\n`)
      git('add', 'Cargo.toml')
      git('commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', version)
    }
    const output = join(dir, 'output')
    writeFileSync(output, '')
    // No gh and no origin: nothing reads as released, so only the version rule decides.
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    const step = version.steps.find((s) => s.id === 'version')
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step?.run ?? 'exit 1'], {
      cwd: dir,
      env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_OUTPUT: output },
    })
    expect(run.exitCode).toBe(0)
    return readFileSync(output, 'utf8').trim().split('\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('only a commit that raises the version over its parent is a release', () => {
  expect(versionStep(['0.1.0'])).toContain('new=false')
  expect(versionStep(['0.1.0', '0.1.0'])).toContain('new=false')
  expect(versionStep(['0.1.0', '0.2.0'])).toEqual(['version=0.2.0', 'new=true'])
})
