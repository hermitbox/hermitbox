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
type Concurrency = { group: string; 'cancel-in-progress': string }
type Context = {
  workflow: string
  event_name: string
  ref: string
  sha: string
  run_id: string
  run_attempt: string
  event: {
    pull_request?: { number: number }
  }
  needs?: { changes?: { outputs?: { version_raised?: string } } }
  inputs?: { full_matrix?: boolean; version_raised?: boolean }
  matrix?: Record<string, string>
}
type Workflow = {
  on: { push?: { branches: string[] } }
  concurrency: Concurrency
  jobs: {
    changes?: { if?: string; outputs?: Record<string, string>; steps: Step[] }
  } & Record<string, { if?: string; needs?: string | string[]; concurrency?: Concurrency }>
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
  const step = loadWorkflow('ci').jobs.changes?.steps.find(({ id }) => id === 'scope')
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
function evaluate(text: string, ctx: Context): string {
  const functions = {
    startsWith: (value: string | undefined, prefix: string) =>
      (value ?? '').toLowerCase().startsWith(prefix.toLowerCase()),
    contains: (values: string[] | undefined, value: string) => (values ?? []).includes(value),
    format: (pattern: string, ...values: string[]) => pattern.replace(/\{(\d+)\}/g, (_, i) => values[Number(i)] ?? ''),
  }
  return text.replace(/\$\{\{(.*?)\}\}/gs, (_, expression: string) => {
    const js = expression.replace(/==/g, '===').replace(/!=/g, '!==')
    const run = new Function('github', 'needs', 'inputs', 'matrix', ...Object.keys(functions), `return (${js})`)
    return String(run(ctx, ctx.needs ?? {}, ctx.inputs ?? {}, ctx.matrix ?? {}, ...Object.values(functions)))
  })
}

function evalConcurrency(block: Concurrency, ctx: Context) {
  const cancel = evaluate(block['cancel-in-progress'], ctx)
  return { group: evaluate(block.group, ctx), cancel: cancel === 'true' }
}

const jobChecks: Record<(typeof workflows)[number], { job: string; matrix?: Record<string, string>; label: string }[]> = {
  ci: [
    { job: 'test', label: 'ci-test' },
    { job: 'host-tests', label: 'ci-host-tests' },
    { job: 'gvisor', label: 'ci-gvisor' },
    { job: 'kernels', matrix: { runner: 'ubuntu-22.04' }, label: 'ci-kernels-ubuntu-22.04' },
    { job: 'supply-chain', label: 'ci-supply-chain' },
    { job: 'control', label: 'ci-control' },
  ],
  'any-host': [
    { job: 'process-tools', label: 'any-host-process-tools' },
    { job: 'vm-artifacts', label: 'any-host-vm-artifacts' },
    { job: 'bundle', label: 'any-host-bundle' },
    { job: 'native-install', matrix: { part: 'tools' }, label: 'any-host-native-install-tools' },
    { job: 'native-vm', label: 'any-host-native-vm' },
    { job: 'native-image', label: 'any-host-native-image' },
    { job: 'containers', matrix: { distro: 'Ubuntu' }, label: 'any-host-containers-Ubuntu' },
    { job: 'containers-extra', matrix: { distro: 'Debian' }, label: 'any-host-containers-extra-Debian' },
    { job: 'booted', matrix: { distro: 'Debian 13' }, label: 'any-host-booted-Debian 13' },
    { job: 'booted-extra', matrix: { distro: 'Ubuntu 24.04' }, label: 'any-host-booted-extra-Ubuntu 24.04' },
    { job: 'user-engine', matrix: { engine: 'podman' }, label: 'any-host-user-engine-podman' },
    { job: 'user-engine-extra', matrix: { engine: 'docker' }, label: 'any-host-user-engine-extra-docker' },
    { job: 'server', label: 'any-host-server' },
    { job: 'arm64', label: 'any-host-arm64' },
  ],
  'any-host-vm': [
    { job: 'inputs', label: 'any-host-vm-inputs' },
    { job: 'memory', label: 'any-host-vm-memory' },
  ],
  engines: [{ job: 'engine', matrix: { engine: 'docker' }, label: 'engines-docker' }],
}

for (const name of workflows) {
  const workflow = loadWorkflow(name)
  test(`${name} pushes match worker and ordinary branches as intended`, () => {
    const patterns = (workflow.on.push?.branches ?? []).map((pattern) => new Bun.Glob(pattern))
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

  test(`${name}: literal prefixes keep Nightly distinct, PRs cancel on close, and jobs protect releases`, () => {
    expect(workflow.concurrency.group).not.toContain('github.workflow')
    expect(workflow.concurrency.group).not.toContain('head_commit.modified')
    const at = (
      block: Concurrency,
      event_name: string,
      ref: string,
      opts: {
        sha?: string
        pr?: number
        run_id?: string
        run_attempt?: string
        version_raised?: string
        matrix?: Record<string, string>
      } = {},
    ) =>
      evalConcurrency(block, {
        workflow: 'Nightly',
        event_name,
        ref,
        sha: opts.sha ?? 'a1',
        run_id: opts.run_id ?? '99',
        run_attempt: opts.run_attempt ?? '1',
        event: { pull_request: opts.pr ? { number: opts.pr } : undefined },
        needs: { changes: { outputs: { version_raised: opts.version_raised ?? 'false' } } },
        matrix: opts.matrix,
      })

    // Main pushes get per-run workflow groups so `changes` inspects Cargo.toml vs HEAD^1 first.
    expect(at(workflow.concurrency, 'push', 'refs/heads/main', { run_id: '101' })).toEqual({
      group: `${name}-main-101`,
      cancel: false,
    })

    // Nightly (`workflow_call`), schedule, and main dispatches keep distinct literal prefixes.
    expect(at(workflow.concurrency, 'workflow_call', 'refs/heads/main', { run_id: '777' })).toEqual({
      group: `${name}-call-777`,
      cancel: false,
    })
    expect(at(workflow.concurrency, 'workflow_dispatch', 'refs/heads/main', { run_id: '555' })).toEqual({
      group: `${name}-dispatch-555`,
      cancel: false,
    })
    expect(at(workflow.concurrency, 'schedule', 'refs/heads/main')).toEqual({
      group: `${name}-refs/heads/main`,
      cancel: false,
    })

    // Worker branches cancel stale proofs; ordinary feature branches never cancel on push.
    expect(at(workflow.concurrency, 'push', 'refs/heads/k15-topic')).toEqual({
      group: `${name}-refs/heads/k15-topic`,
      cancel: true,
    })
    expect(at(workflow.concurrency, 'workflow_dispatch', 'refs/heads/k15-topic')).toEqual({
      group: `${name}-refs/heads/k15-topic`,
      cancel: true,
    })
    expect(at(workflow.concurrency, 'push', 'refs/heads/topic')).toEqual({
      group: `${name}-refs/heads/topic`,
      cancel: false,
    })

    // Pull requests (where triggered) share a per-PR cancellable group so merge/close cancels in-flight runs.
    if (name !== 'any-host') {
      expect(at(workflow.concurrency, 'pull_request', 'refs/pull/7/merge', { pr: 7 })).toEqual({
        group: `${name}-pr-7`,
        cancel: true,
      })
    }

    // Every job carrying a push-main concurrency group must be checked below so none can drift untested.
    const checkedJobs = new Set(jobChecks[name].map((entry) => entry.job))
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      if (job.concurrency?.group.includes('push-main')) {
        expect(checkedJobs.has(jobId), `${name}.${jobId} missing from jobChecks`).toBe(true)
      }
    }

    // First attempts cancel superseded non-release main pushes while re-runs never self-cancel and releases stay isolated.
    for (const { job, matrix, label } of jobChecks[name]) {
      const block = workflow.jobs[job]?.concurrency
      expect(block, `${name}.${job} concurrency`).toBeDefined()
      if (!block) continue
      expect(
        at(block, 'push', 'refs/heads/main', { run_attempt: '1', version_raised: 'false', matrix }),
        `${name}.${job} non-release attempt 1`,
      ).toEqual({
        group: `${label}-push-main`,
        cancel: true,
      })
      expect(
        at(block, 'push', 'refs/heads/main', { run_attempt: '2', version_raised: 'false', matrix }),
        `${name}.${job} non-release attempt 2 rerun`,
      ).toEqual({
        group: `${label}-push-main`,
        cancel: false,
      })
      expect(
        at(block, 'push', 'refs/heads/main', { sha: 'rel1', run_attempt: '1', version_raised: 'true', matrix }),
        `${name}.${job} release attempt 1`,
      ).toEqual({
        group: `${label}-release-rel1`,
        cancel: false,
      })
      expect(
        at(block, 'push', 'refs/heads/main', { sha: 'rel1', run_attempt: '2', version_raised: 'true', matrix }),
        `${name}.${job} release attempt 2 rerun`,
      ).toEqual({
        group: `${label}-release-rel1`,
        cancel: false,
      })
      expect(at(block, 'workflow_call', 'refs/heads/main', { run_id: '777', matrix }), `${name}.${job} nightly`).toEqual({
        group: `${label}-run-777`,
        cancel: false,
      })
    }
  })
}

test('ci-acceptance cancels superseded non-release main runs on attempt 1, preserves re-runs, and isolates releases and Nightly', () => {
  const acceptance = loadWorkflow('ci-acceptance')
  const at = (
    event_name: string,
    inputs: { full_matrix?: boolean; version_raised?: boolean },
    sha = 'a1',
    run_id = '99',
    run_attempt = '1',
  ) =>
    evalConcurrency(acceptance.concurrency, {
      workflow: 'Nightly',
      event_name,
      ref: 'refs/heads/main',
      sha,
      run_id,
      run_attempt,
      event: {},
      inputs,
    })
  expect(at('push', { full_matrix: false, version_raised: false }, 'a1', '99', '1')).toEqual({
    group: 'ci-acceptance-push-main',
    cancel: true,
  })
  expect(at('push', { full_matrix: false, version_raised: false }, 'a1', '99', '2')).toEqual({
    group: 'ci-acceptance-push-main',
    cancel: false,
  })
  expect(at('push', { full_matrix: false, version_raised: true }, 'rel1', '99', '1')).toEqual({
    group: 'ci-acceptance-release-rel1',
    cancel: false,
  })
  expect(at('push', { full_matrix: false, version_raised: true }, 'rel1', '99', '2')).toEqual({
    group: 'ci-acceptance-release-rel1',
    cancel: false,
  })
  expect(at('workflow_call', { full_matrix: true, version_raised: false }, 'a1', '777')).toEqual({
    group: 'ci-acceptance-nightly-777',
    cancel: false,
  })
})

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
  const changes = workflow.jobs.changes
  if (!changes) throw new Error(`Missing changes job in ${name}`)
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
    if (name === 'any-host') {
      expect(changes.outputs?.release).toBe("${{ steps.suites.outputs.release || 'false' }}")
      expect(changes.outputs?.vm).toBe("${{ steps.suites.outputs.vm || 'true' }}")
    }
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
            : id === 'vm-artifacts'
              ? `(needs.changes.outputs.vm == 'true' || needs.changes.outputs.full_matrix == 'true')`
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
        expect(flat(job.if), id).toContain('!cancelled()')
        expect(flat(job.if), id).toContain("needs.bundle.result == 'success'")
        expect(flat(job.if), id).toContain("needs.changes.outputs.release != 'true'")
        if (id === 'native-vm') {
          expect(flat(job.if), id).toContain("needs.vm-artifacts.result == 'success' || needs.vm-artifacts.result == 'skipped'")
        }
        continue
      }
      if (name === 'any-host' && id === 'bundle') {
        expect(needs).toEqual(['changes', 'process-tools', 'vm-artifacts'])
        expect(flat(job.if)).toContain("needs.process-tools.result == 'success'")
        expect(flat(job.if)).toContain("needs.vm-artifacts.result == 'success' || needs.vm-artifacts.result == 'skipped'")
        continue
      }
      if (name === 'any-host' && id === 'arm64-release-cache') {
        expect(needs).toEqual(['changes'])
        expect(flat(job.if)).toContain("needs.changes.outputs.full_matrix == 'true'")
        expect(flat(job.if)).toContain("github.ref == 'refs/heads/main'")
        continue
      }
      if (name === 'any-host-vm' && id === 'memory') {
        expect(needs).toEqual(['changes', 'inputs'])
        expect(flat(job.if), id).toContain("needs.inputs.outputs.runtime-available == 'true'")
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

test('codeql cancels superseded non-release main pushes on attempt 1, preserves re-runs, and isolates releases', () => {
  const codeql = loadWorkflow('codeql')
  const at = (
    block: Concurrency,
    event_name: string,
    ref: string,
    opts: {
      sha?: string
      pr?: number
      run_id?: string
      run_attempt?: string
      version_raised?: string
      language?: string
    } = {},
  ) =>
    evalConcurrency(block, {
      workflow: 'CodeQL',
      event_name,
      ref,
      sha: opts.sha ?? 'a1',
      run_id: opts.run_id ?? '99',
      run_attempt: opts.run_attempt ?? '1',
      event: { pull_request: opts.pr ? { number: opts.pr } : undefined },
      needs: { changes: { outputs: { version_raised: opts.version_raised ?? 'false' } } },
      matrix: opts.language ? { language: opts.language } : undefined,
    })

  expect(at(codeql.concurrency, 'pull_request', 'refs/pull/7/merge', { pr: 7 })).toEqual({
    group: 'codeql-pr-7',
    cancel: true,
  })
  expect(at(codeql.concurrency, 'push', 'refs/heads/main', { run_id: '101' })).toEqual({
    group: 'codeql-main-101',
    cancel: false,
  })
  const analyze = codeql.jobs.analyze?.concurrency
  expect(analyze).toBeDefined()
  if (!analyze) return
  for (const language of ['rust', 'actions']) {
    expect(
      at(analyze, 'push', 'refs/heads/main', { run_attempt: '1', version_raised: 'false', language }),
    ).toEqual({
      group: `codeql-analyze-${language}-push-main`,
      cancel: true,
    })
    expect(
      at(analyze, 'push', 'refs/heads/main', { run_attempt: '2', version_raised: 'false', language }),
    ).toEqual({
      group: `codeql-analyze-${language}-push-main`,
      cancel: false,
    })
    expect(
      at(analyze, 'push', 'refs/heads/main', {
        sha: 'rel1',
        run_attempt: '1',
        version_raised: 'true',
        language,
      }),
    ).toEqual({
      group: `codeql-analyze-${language}-release-rel1`,
      cancel: false,
    })
    expect(
      at(analyze, 'push', 'refs/heads/main', {
        sha: 'rel1',
        run_attempt: '2',
        version_raised: 'true',
        language,
      }),
    ).toEqual({
      group: `codeql-analyze-${language}-release-rel1`,
      cancel: false,
    })
    expect(at(analyze, 'schedule', 'refs/heads/main', { run_id: '202', language })).toEqual({
      group: `codeql-analyze-${language}-run-202`,
      cancel: false,
    })
  }
})
