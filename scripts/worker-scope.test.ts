/**
 * How the four proving workflows treat a worker branch (k and a digit, or codex/), pull requests,
 * Nightly (`workflow_call`), and main: which runs start, how they share concurrency (a newer push
 * to main cancels an older non-release push, while a release commit gets its own non-cancellable
 * group; PRs cancel on synchronize and close), and how main pushes and proofs narrow suites.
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
  run_id: string
  event: {
    head_commit?: { modified: string[]; message: string }
    pull_request?: { number: number }
  }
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

test('CI selects quick for worker pushes and same-repo PRs, skips worker PRs, and fully tests main and forks', () => {
  const step = loadWorkflow('ci').jobs.changes.steps.find(({ id }) => id === 'scope')
  if (!step) throw new Error('Missing CI scope step')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-worker-scope-'))
  const output = join(dir, 'output')
  try {
    for (const [branch, worker] of branches) {
      const events = [
        ['push', branch, '', 'false', worker ? 'quick' : 'full'],
        ['pull_request', '62/merge', branch, 'true', worker ? 'none' : 'quick'],
        ['pull_request', '62/merge', branch, 'false', 'full'],
        ['workflow_dispatch', branch, '', 'false', branch === 'main' ? 'full' : 'proof'],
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

/** GitHub's expressions as these concurrency blocks use them, evaluated in JavaScript. */
function evaluate(text: string, github: Context): string {
  const functions = {
    startsWith: (value: string | undefined, prefix: string) =>
      (value ?? '').toLowerCase().startsWith(prefix.toLowerCase()),
    contains: (values: string[] | undefined, value: string) => (values ?? []).includes(value),
    format: (pattern: string, ...values: string[]) => pattern.replace(/\{(\d+)\}/g, (_, i) => values[Number(i)] ?? ''),
  }
  return text.replace(/\$\{\{(.*?)\}\}/gs, (_, expression: string) => {
    const js = expression.replace(/==/g, '===')
    const run = new Function('github', ...Object.keys(functions), `return (${js})`)
    return String(run(github, ...Object.values(functions)))
  })
}

function concurrency(workflow: Workflow, github: Context) {
  const cancel = evaluate(workflow.concurrency['cancel-in-progress'], github)
  return { group: evaluate(workflow.concurrency.group, github), cancel: cancel === 'true' }
}

for (const name of workflows) {
  const workflow = loadWorkflow(name)
  test(`${name} pushes match worker and ordinary branches as intended`, () => {
    const patterns = workflow.on.push.branches.map((pattern) => new Bun.Glob(pattern))
    for (const [branch, worker] of branches) {
      expect(
        patterns.some((pattern) => pattern.match(branch)),
        branch,
      ).toBe(branch === 'main' || worker)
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

  test(`${name}: non-release main pushes cancel older pushes, release commits never cancel, PRs cancel on close`, () => {
    const prefix = name === 'ci' ? 'ci' : name
    const at = (
      event_name: string,
      ref: string,
      opts: { sha?: string; modified?: string[]; message?: string; pr?: number; run_id?: string } = {},
    ) =>
      concurrency(workflow, {
        workflow: name,
        event_name,
        ref,
        sha: opts.sha ?? 'a1',
        run_id: opts.run_id ?? '99',
        event: {
          head_commit: { modified: opts.modified ?? ['src/main.rs'], message: opts.message ?? 'Fix bug' },
          pull_request: opts.pr ? { number: opts.pr } : undefined,
        },
      })

    // Ordinary pushes to main share one cancellable group.
    const ordinary = at('push', 'refs/heads/main')
    expect(ordinary).toEqual({ group: `${prefix}-push-main`, cancel: true })
    expect(at('push', 'refs/heads/main', { sha: 'b2' })).toEqual(ordinary)

    // Release commits (modifying Cargo.toml or titled "Release ...") get a unique non-cancellable group.
    expect(at('push', 'refs/heads/main', { sha: 'rel1', modified: ['Cargo.toml'] })).toEqual({
      group: `${prefix}-release-rel1`,
      cancel: false,
    })
    expect(at('push', 'refs/heads/main', { sha: 'rel2', message: 'Release 0.2.12 (#120)' })).toEqual({
      group: `${prefix}-release-rel2`,
      cancel: false,
    })

    // Nightly (`workflow_call`), schedule, and main dispatches keep their own non-cancellable groups.
    expect(at('workflow_call', 'refs/heads/main', { run_id: '777' })).toEqual({
      group: `${prefix}-call-777`,
      cancel: false,
    })
    expect(at('workflow_dispatch', 'refs/heads/main', { run_id: '555' })).toEqual({
      group: `${prefix}-dispatch-555`,
      cancel: false,
    })
    expect(at('schedule', 'refs/heads/main')).toEqual({ group: `${prefix}-refs/heads/main`, cancel: false })

    // Worker branches cancel stale proofs; ordinary feature branches never cancel on push.
    expect(at('push', 'refs/heads/k15-topic')).toEqual({ group: `${prefix}-refs/heads/k15-topic`, cancel: true })
    expect(at('workflow_dispatch', 'refs/heads/k15-topic')).toEqual({
      group: `${prefix}-refs/heads/k15-topic`,
      cancel: true,
    })
    expect(at('push', 'refs/heads/topic')).toEqual({ group: `${prefix}-refs/heads/topic`, cancel: false })

    // Pull requests (where triggered) share a per-PR cancellable group so merge/close cancels in-flight runs.
    if (name !== 'any-host') {
      expect(at('pull_request', 'refs/pull/7/merge', { pr: 7 })).toEqual({
        group: `${prefix}-pr-7`,
        cancel: true,
      })
    }
  })
}

const proven = [
  ['any-host', 'hosts', ['process-tools', 'vm-artifacts', 'arm64']],
  ['any-host-vm', 'vm', ['inputs']],
  ['engines', 'engines', ['engine']],
] as const
const installs = [
  'native-install',
  'native-vm',
  'native-image',
  'native-evidence',
  'containers',
  'containers-extra',
  'booted',
  'booted-extra',
  'user-engine',
  'user-engine-extra',
  'server',
]

for (const [name, suite, gated] of proven) {
  const workflow = loadWorkflow(name)
  const { changes } = workflow.jobs
  const flat = (text?: string) => (text ?? '').replace(/\s+/g, ' ')

  test(`${name} narrows worker proofs and main pushes, and runs full on Nightly/schedule/full_matrix`, () => {
    if (name === 'any-host') {
      expect(changes.if).toBe("github.event_name != 'push' || github.ref == 'refs/heads/main'")
    } else {
      expect(flat(changes.if)).toContain("github.event_name != 'push' || github.ref == 'refs/heads/main'")
      expect(flat(changes.if)).toContain("github.event.action != 'closed'")
    }
    const step = changes.steps.find(({ id }) => id === 'scope')
    expect(step?.if).toBe(name === 'any-host' ? undefined : "github.event_name != 'pull_request'")
    const dir = mkdtempSync(join(tmpdir(), 'hermitbox-worker-proof-'))
    try {
      for (const [branch, worker] of branches) {
        const ask = (event: string, full = 'false') =>
          runStep(step?.run, { EVENT: event, BRANCH: branch, FULL: full }, join(dir, 'output'))
        expect(ask('workflow_dispatch'), branch).toBe(`proof=${worker}\nmain=false\nnarrow=${worker}`)
        expect(ask('push'), branch).toBe(`proof=false\nmain=${branch === 'main'}\nnarrow=${branch === 'main'}`)
        expect(ask('push', 'true'), branch).toBe(`proof=false\nmain=${branch === 'main'}\nnarrow=false`)
        expect(ask('schedule', 'true'), branch).toBe('proof=false\nmain=false\nnarrow=false')
      }
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  test(`${name} passes its workflow filename to changed-suites so main narrows against its own last green commit`, () => {
    const asks = "steps.scope.outputs.proof == 'true' || steps.scope.outputs.main == 'true'"
    const checkout = changes.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'))
    expect(checkout?.if).toBe(asks)
    expect(String(checkout?.with?.['fetch-depth'])).toBe('0')
    const suites = changes.steps.find(({ id }) => id === 'suites')
    expect(suites?.uses).toBe('./.github/actions/changed-suites')
    expect(suites?.if).toBe(asks)
    expect(suites?.with?.narrow).toBe('${{ steps.scope.outputs.narrow }}')
    expect(suites?.with?.release).toBe('true')
    expect(suites?.with?.workflow).toBe(`${name}.yml`)
    const permissions = (changes as { permissions?: Record<string, string> }).permissions
    if (permissions) expect(permissions.actions).toBe('read')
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
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (id === 'changes' || (gated as readonly string[]).includes(id)) continue
      const needs = [job.needs ?? []].flat()
      expect(needs.length, id).toBeGreaterThan(0)
      if (name === 'any-host' && installs.includes(id)) {
        expect(needs, id).toContain('changes')
        expect(needs, id).toContain('bundle')
        expect(flat(job.if), id).toContain("needs.changes.outputs.release != 'true'")
        continue
      }
      if (name === 'any-host' && id === 'bundle') {
        expect(needs).toEqual(['changes', 'process-tools', 'vm-artifacts'])
        expect(job.if).toBeUndefined()
        continue
      }
      expect(needs, id).not.toContain('changes')
    }
    if (name === 'any-host') {
      const installers = Object.entries(workflow.jobs).filter(([, job]) => [job.needs].flat().includes('bundle'))
      expect(installers.map(([id]) => id).sort()).toEqual([...installs].sort())
    }
  })
}
