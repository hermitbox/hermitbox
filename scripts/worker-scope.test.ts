/**
 * How the four proving workflows treat a worker branch (k and a digit, or codex/) and main: which
 * runs its pushes, pull requests and proofs start, how they share concurrency (a newer push to main
 * cancels an older run, but never a release's), and how a proof narrows Any host, VM experiments
 * and Rootless engines to what the branch's files reach, and a proof or a push to main that only
 * raises the version to the release's builds. Which files reach which suites, and CI's own wiring
 * of it, are changed-suites.test.ts's.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = { id?: string; if?: string; uses?: string; run?: string; with?: Record<string, string> }
type Context = {
  workflow: string
  event_name: string
  ref: string
  sha: string
  event: { head_commit?: { modified: string[] } }
}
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
    const main = "github.event_name == 'push' && github.ref == 'refs/heads/main'"
    const vm = name === 'any-host-vm'
    const cancel = vm ? `github.event_name == 'pull_request' || ${main} || ${worker}` : `${main} || ${worker}`
    const release =
      `\${{ ${main} && (contains(github.event.head_commit.modified, 'Cargo.toml') && ` +
      "format('release-{0}-', github.sha) || 'push-') || '' }}"
    const dispatch = vm
      ? `\${{ github.event_name == 'workflow_dispatch' && !(${worker}) && 'dispatch-' || '' }}`
      : ''
    expect(workflow.concurrency['cancel-in-progress']).toBe(`\${{ ${cancel} }}`)
    expect(workflow.concurrency.group).toBe(`\${{ github.workflow }}-${release}${dispatch}\${{ github.ref }}`)
  })

  test(`${name}: a newer push to main cancels an older run, but never a release's`, () => {
    const at = (event: string, ref: string, modified: string[] = ['src/main.rs'], sha = 'a1') =>
      concurrency(workflow, { workflow: name, event_name: event, ref, sha, event: { head_commit: { modified } } })
    const push = at('push', 'refs/heads/main')
    const later = at('push', 'refs/heads/main', ['docs/vm.md'], 'b2')
    // Main's pushes share one group and each cancels the run before it.
    expect(push).toEqual({ group: `${name}-push-refs/heads/main`, cancel: true })
    expect(later).toEqual(push)
    // A push that changes Cargo.toml, as a release does, is alone in its group: nothing cancels it.
    const release = at('push', 'refs/heads/main', ['Cargo.toml', 'Cargo.lock'], 'c3')
    expect(release.group).toBe(`${name}-release-c3-refs/heads/main`)
    expect(at('push', 'refs/heads/main', ['Cargo.toml'], 'd4').group).not.toBe(release.group)
    // The schedule and dispatches on main keep their own group and cancel nothing.
    const kept = { group: `${name}-${name === 'any-host-vm' ? 'dispatch-' : ''}refs/heads/main`, cancel: false }
    expect(at('workflow_dispatch', 'refs/heads/main')).toEqual(kept)
    expect(at('schedule', 'refs/heads/main')).toEqual({ group: `${name}-refs/heads/main`, cancel: false })
    // A worker branch's push and proof share their group and cancel; another branch's never.
    expect(at('push', 'refs/heads/k15-topic', ['Cargo.toml'])).toEqual({ group: `${name}-refs/heads/k15-topic`, cancel: true })
    expect(at('workflow_dispatch', 'refs/heads/k15-topic')).toEqual({ group: `${name}-refs/heads/k15-topic`, cancel: true })
    expect(at('push', 'refs/heads/topic')).toEqual({ group: `${name}-refs/heads/topic`, cancel: false })
    expect(at('pull_request', 'refs/pull/7/merge').cancel).toBe(name === 'any-host-vm')
  })
}

/** GitHub's expressions as these concurrency blocks use them, evaluated in JavaScript. */
function evaluate(text: string, github: Context): string {
  const functions = {
    startsWith: (value: string, prefix: string) => value.toLowerCase().startsWith(prefix.toLowerCase()),
    contains: (values: string[] | undefined, value: string) => (values ?? []).includes(value),
    format: (pattern: string, ...values: string[]) => pattern.replace(/\{(\d+)\}/g, (_, i) => values[Number(i)] ?? ''),
  }
  return text.replace(/\$\{\{(.*?)\}\}/gs, (_, expression: string) => {
    const js = expression.replace(/==/g, "===")
    const run = new Function('github', ...Object.keys(functions), `return (${js})`)
    return String(run(github, ...Object.values(functions)))
  })
}

function concurrency(workflow: Workflow, github: Context) {
  const cancel = evaluate(workflow.concurrency['cancel-in-progress'], github)
  return { group: evaluate(workflow.concurrency.group, github), cancel: cancel === 'true' }
}

// A worker branch's proof (a dispatch on it) narrows Any host, VM experiments and Rootless engines
// to what its files reach, and a proof or a push to main that only raises the version runs Any
// host's bundle build alone; every other dispatch, push and schedule takes every job.
const proven = [
  ['any-host', 'hosts', ['release-build', 'process-tools', 'arm64']],
  ['any-host-vm', 'vm', ['inputs']],
  ['engines', 'engines', ['engine']],
] as const
// Any host's jobs that install the bundle, which a version alone skips.
const installs = ['native-install', 'native-vm', 'native-image', 'native-evidence', 'containers', 'booted', 'user-engine', 'server']

for (const [name, suite, gated] of proven) {
  const workflow = loadWorkflow(name)
  const { changes } = workflow.jobs
  const flat = (text?: string) => (text ?? '').replace(/\s+/g, ' ')

  test(`${name} finds a worker branch's proof by its branch, ignoring case, and a push to main`, () => {
    // Every run asks but a worker branch's push, whose jobs all skip without a runner.
    expect(changes.if).toBe("github.event_name != 'push' || github.ref == 'refs/heads/main'")
    const step = changes.steps.find(({ id }) => id === 'scope')
    // Any host has no pull requests; the others' ask with their filter instead.
    expect(step?.if).toBe(name === 'any-host' ? undefined : "github.event_name != 'pull_request'")
    const dir = mkdtempSync(join(tmpdir(), 'hermitbox-worker-proof-'))
    try {
      for (const [branch, worker] of branches) {
        const ask = (event: string) => runStep(step?.run, { EVENT: event, BRANCH: branch }, join(dir, 'output'))
        expect(ask('workflow_dispatch'), branch).toBe(`proof=${worker}\nmain=false`)
        expect(ask('push'), branch).toBe(`proof=false\nmain=${branch === 'main'}`)
        expect(ask('schedule'), branch).toBe('proof=false\nmain=false')
      }
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  test(`${name} lists a proof's files alone, asks a proof and main whether it is a version, and otherwise takes its suites`, () => {
    const asks = "steps.scope.outputs.proof == 'true' || steps.scope.outputs.main == 'true'"
    const checkout = changes.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'))
    expect(checkout?.if).toBe(asks)
    // The comparison with main, or with main's parent, needs main's history.
    expect(String(checkout?.with?.['fetch-depth'])).toBe('0')
    const suites = changes.steps.find(({ id }) => id === 'suites')
    expect(suites?.uses).toBe('./.github/actions/changed-suites')
    expect(suites?.if).toBe(asks)
    expect(suites?.with?.narrow).toBe('${{ steps.scope.outputs.proof }}')
    expect(suites?.with?.release).toBe('true')
    // Main's push reads its parent's runs.
    const permissions = (changes as { permissions?: Record<string, string> }).permissions
    if (permissions) expect(permissions.actions).toBe('read')
    // No answer, as on another branch's dispatch or the schedule, is every suite; a pull request
    // keeps its filter.
    const filter = name === 'any-host' ? '' : `steps.filter.outputs.${suite} || `
    expect(changes.outputs?.[suite]).toBe(`\${{ ${filter}steps.suites.outputs.${suite} || 'true' }}`)
    if (name === 'any-host') expect(changes.outputs?.release).toBe("${{ steps.suites.outputs.release || 'false' }}")
  })

  test(`${name} runs its suites only when the change reaches them`, () => {
    for (const id of gated) {
      const job = workflow.jobs[id]
      expect([job.needs].flat(), id).toContain('changes')
      expect(flat(job.if), id).toStartWith('!cancelled() && ')
      const asked =
        name !== 'any-host'
          ? `!cancelled() && needs.changes.outputs.${suite} == 'true' && `
          : id === 'arm64'
            ? `&& needs.changes.outputs.hosts == 'true'`
            : `(needs.changes.outputs.hosts == 'true' || needs.changes.outputs.release == 'true')`
      expect(flat(job.if), id).toContain(asked)
      if (id === 'arm64') expect(job.if, id).not.toContain('release')
    }
    // Every other job waits on one of those and adds no condition that would run it without them.
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (id === 'changes' || (gated as readonly string[]).includes(id)) continue
      const needs = [job.needs ?? []].flat()
      expect(needs.length, id).toBeGreaterThan(0)
      // Those that install Any host's bundle read `changes` only to skip a version alone.
      if (name === 'any-host' && installs.includes(id)) {
        expect(needs, id).toContain('changes')
        expect(needs, id).toContain('bundle')
        expect(flat(job.if), id).toContain("needs.changes.outputs.release != 'true'")
        continue
      }
      expect(needs, id).not.toContain('changes')
      // A job may run past a failed part (to keep its evidence), but never without what it needs.
      if (name === 'any-host' && job.if !== undefined) {
        expect(flat(job.if), id).toContain('!cancelled() && ')
        expect(needs.some((need) => flat(job.if).includes(`needs.${need}.result == 'success'`)), id).toBe(true)
      }
    }
    if (name === 'any-host') {
      // A version alone still builds the host bundle: the chain to it has no other condition.
      for (const id of ['vm-artifacts', 'bundle']) expect(workflow.jobs[id]?.if, id).toBeUndefined()
      const installers = Object.entries(workflow.jobs).filter(([, job]) => [job.needs].flat().includes('bundle'))
      expect(installers.map(([id]) => id).sort()).toEqual([...installs].sort())
    }
  })
}
