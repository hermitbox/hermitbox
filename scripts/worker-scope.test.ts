/**
 * How the four proving workflows treat a worker branch (k and a digit, or codex/): which runs its
 * pushes, pull requests and proofs start, how they share concurrency, and how a proof narrows Any
 * host, VM experiments and Rootless engines to what the branch's files reach. Which files reach
 * which suites, and CI's own wiring of it, are changed-suites.test.ts's.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = { id?: string; if?: string; uses?: string; run?: string; with?: Record<string, string> }
type Workflow = {
  on: { push: { branches: string[] } }
  concurrency: { group: string; 'cancel-in-progress': string }
  jobs: {
    changes: { if?: string; outputs?: Record<string, string>; steps: Step[] }
  } & Record<string, { if?: string; needs?: string | string[] }>
}

const workflows = ['ci', 'any-host', 'engines', 'any-host-vm'] as const
const branches = [
  ['k0', true],
  ['k9-feature', true],
  ['K3-topic/nested/fix', true],
  ['codex/topic', true],
  ['CoDeX/nested/topic', true],
  ['k', false],
  ['kernel-docs', false],
  ['topic/k8', false],
  ['codex', false],
  ['codex-other/topic', false],
  ['main', false],
] as const

function loadWorkflow(name: string): Workflow {
  const path = join(import.meta.dir, '..', '.github', 'workflows', `${name}.yml`)
  return Bun.YAML.parse(readFileSync(path, 'utf8')) as Workflow
}

function runStep(run: string | undefined, env: Record<string, string>, output: string) {
  writeFileSync(output, '')
  const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', run ?? 'exit 1'], {
    env: { ...process.env, ...env, GITHUB_OUTPUT: output },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return readFileSync(output, 'utf8').trim()
}

test('CI selects quick worker pushes and proofs, skips same-repository worker PRs and fully tests the rest', () => {
  const step = loadWorkflow('ci').jobs.changes.steps.find(({ id }) => id === 'scope')
  if (!step) throw new Error('Missing CI scope step')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-worker-scope-'))
  const output = join(dir, 'output')
  try {
    for (const [branch, worker] of branches) {
      const events = [
        ['push', branch, '', 'false', worker ? 'quick' : 'full'],
        ['pull_request', '62/merge', branch, 'true', worker ? 'none' : 'full'],
        ['pull_request', '62/merge', branch, 'false', 'full'],
        ['workflow_dispatch', branch, '', 'false', worker ? 'proof' : 'full'],
      ] as const
      for (const [event, ref, head, sameRepo, scope] of events) {
        const env = { EVENT: event, BRANCH: ref, HEAD: head, SAME_REPOSITORY: sameRepo }
        expect(runStep(step.run, env, output), `${event} ${branch} same repo=${sameRepo}`).toBe(`scope=${scope}`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

for (const name of workflows) {
  const workflow = loadWorkflow(name)
  test(`${name} pushes match worker and ordinary branches as intended`, () => {
    const patterns = workflow.on.push.branches.map((pattern) => new Bun.Glob(pattern))
    for (const [branch, worker] of branches) {
      expect(
        patterns.some((pattern) => pattern.match(branch)),
        branch,
      ).toBe(name === 'ci' || branch === 'main' || worker)
    }
  })

  if (name !== 'ci') {
    test(`${name} runs its suites on pushes to main alone`, () => {
      const guarded = Object.entries(workflow.jobs).filter(([, job]) =>
        job.if?.includes("github.event_name != 'push'"),
      )
      expect(guarded.length).toBeGreaterThan(0)
      for (const [id, job] of guarded) {
        const refs = [...(job.if ?? '').matchAll(/github\.ref == '([^']+)'/g)].map((m) => m[1])
        for (const [branch] of branches) {
          expect(refs.includes(`refs/heads/${branch}`), `${id} on a push to ${branch}`).toBe(
            branch === 'main',
          )
        }
      }
    })
  }

  test(`${name} uses the worker predicate for concurrency`, () => {
    const prefixes = [...Array.from({ length: 10 }, (_, i) => `k${i}`), 'codex/']
    const worker = prefixes.map((prefix) => `startsWith(github.ref, 'refs/heads/${prefix}')`).join(' || ')
    const vm = name === 'any-host-vm'
    const cancel = vm ? `github.event_name == 'pull_request' || ${worker}` : worker
    const dispatch = vm
      ? `\${{ github.event_name == 'workflow_dispatch' && !(${worker}) && 'dispatch-' || '' }}`
      : ''
    expect(workflow.concurrency['cancel-in-progress']).toBe(`\${{ ${cancel} }}`)
    expect(workflow.concurrency.group).toBe(`\${{ github.workflow }}-${dispatch}\${{ github.ref }}`)
  })
}

// A worker branch's proof (a dispatch on it) narrows Any host, VM experiments and Rootless engines
// to what its files reach; every other dispatch, and every push and schedule, takes every job.
const proven = [
  ['any-host', 'hosts', ['release-build', 'process-tools', 'arm64']],
  ['any-host-vm', 'vm', ['inputs']],
  ['engines', 'engines', ['engine']],
] as const

for (const [name, suite, gated] of proven) {
  const workflow = loadWorkflow(name)
  const { changes } = workflow.jobs
  const flat = (text?: string) => (text ?? '').replace(/\s+/g, ' ')

  test(`${name} finds a worker branch's proof by its branch, ignoring case`, () => {
    const step = changes.steps.find(({ id }) => id === 'scope')
    // Any host asks only on a dispatch; the others ask on a pull request too, with their filter.
    if (name === 'any-host') expect(changes.if).toBe("github.event_name == 'workflow_dispatch'")
    else expect(step?.if).toBe("github.event_name == 'workflow_dispatch'")
    const dir = mkdtempSync(join(tmpdir(), 'hermitbox-worker-proof-'))
    try {
      for (const [branch, worker] of branches) {
        expect(runStep(step?.run, { BRANCH: branch }, join(dir, 'output')), branch).toBe(`proof=${worker}`)
      }
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  test(`${name} lists a proof's files alone and otherwise takes its suites`, () => {
    expect(changes.if).toContain("github.event_name == 'workflow_dispatch'")
    const proof = "steps.scope.outputs.proof == 'true'"
    const checkout = changes.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'))
    expect(checkout?.if).toBe(proof)
    // The comparison with main needs main's history.
    expect(String(checkout?.with?.['fetch-depth'])).toBe('0')
    const suites = changes.steps.find(({ id }) => id === 'suites')
    expect(suites?.uses).toBe('./.github/actions/changed-suites')
    expect(suites?.if).toBe(proof)
    expect(suites?.with?.narrow).toBe('true')
    // No answer, as on another branch's dispatch, is every suite; a pull request keeps its filter.
    const filter = name === 'any-host' ? '' : `steps.filter.outputs.${suite} || `
    expect(changes.outputs?.[suite]).toBe(`\${{ ${filter}steps.suites.outputs.${suite} || 'true' }}`)
  })

  test(`${name} runs its suites on a dispatch only when the change reaches them`, () => {
    const asked =
      name === 'any-host'
        ? `(github.event_name != 'workflow_dispatch' || needs.changes.outputs.${suite} == 'true')`
        : `(github.event_name != 'pull_request' && github.event_name != 'workflow_dispatch' || needs.changes.outputs.${suite} == 'true')`
    for (const id of gated) {
      const job = workflow.jobs[id]
      expect([job.needs].flat(), id).toContain('changes')
      expect(flat(job.if), id).toStartWith('!cancelled() && ')
      expect(flat(job.if), id).toContain(asked)
    }
    // Every other job waits on one of those and adds no condition that would run it without them.
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (id === 'changes' || (gated as readonly string[]).includes(id)) continue
      const needs = [job.needs ?? []].flat()
      expect(needs.length, id).toBeGreaterThan(0)
      expect(needs, id).not.toContain('changes')
      // A job may run past a failed part (to keep its evidence), but never without what it needs.
      if (name === 'any-host' && job.if !== undefined) {
        expect(flat(job.if), id).toContain('!cancelled() && ')
        expect(needs.some((need) => flat(job.if).includes(`needs.${need}.result == 'success'`)), id).toBe(true)
      }
    }
  })
}
