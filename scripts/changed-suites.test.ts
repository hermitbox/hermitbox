// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * CI's choice of suites from the files a change touches (scripts/changed-suites.sh and the
 * changed-suites action that runs it), and the wiring around it in ci.yml: quick worker pushes,
 * proofs, PRs, and ordinary main pushes (diffed against each workflow's last green main commit)
 * narrow suites, while Nightly, schedule, and full_matrix run everything.
 */
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative } from 'node:path'

const root = join(import.meta.dir, '..')
const names = [
  'rust',
  'gvisor',
  'workspaces',
  'acceptance',
  'hosts',
  'hosts_full_distros',
  'vm',
  'engines',
  'stacks',
  'coding_agents',
] as const
type Suite = (typeof names)[number]
const allOutputs = [...names, 'docs_only', 'release'] as const

function run(files: string[] | null, release?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-changed-suites-'))
  try {
    const list = join(dir, 'files')
    const output = join(dir, 'output')
    if (files) writeFileSync(list, files.map((file) => `${file}\n`).join(''))
    writeFileSync(output, '')
    const args = ['bash', join(root, 'scripts', 'changed-suites.sh'), list, ...(release ? [release] : [])]
    const result = Bun.spawnSync(args, { env: { ...process.env, GITHUB_OUTPUT: output } })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    ) as Record<(typeof allOutputs)[number], string>
  } finally {
    rmSync(dir, { recursive: true })
  }
}

/** The suites a list of files reaches, by name, when the change is more than a version. */
function suites(files: string[] | null, release?: string): Suite[] {
  const answer = run(files, release)
  expect(Object.keys(answer).sort()).toEqual([...allOutputs].sort())
  for (const value of Object.values(answer)) expect(['true', 'false']).toContain(value)
  expect(answer.release).toBe('false')
  return names.filter((name) => answer[name] === 'true')
}

const every = [...names]

test('a change reaches the suites that read its files', () => {
  const cases: [string[], Suite[]][] = [
    // Pure docs/site/prose: workspaces alone (and docs_only=true).
    [['docs/guides/virtual-machines.md', 'docs/fleet.md', 'AGENTS.md', 'CONTRIBUTING.md', 'docs/reference/capabilities.md'], ['workspaces']],
    [['site/src/pages/index.astro', 'infra/docs/src/index.ts', 'REUSE.toml'], ['workspaces']],
    // Prose the installed product runs or carries, or that acceptance checks.
    [['README.md'], ['workspaces', 'acceptance', 'hosts']],
    [
      ['docs/integrations/github-actions.md', 'docs/integrations/rivet.md', 'docs/licences/micromamba-builder.json'],
      ['workspaces', 'acceptance', 'hosts'],
    ],
    [['docs/get-started/quickstart.md', 'docs/get-started/typescript.md', 'docs/get-started/rust.md', 'docs/guides/webhooks.md'], ['workspaces', 'acceptance', 'hosts']],
    [['docs/get-started/install.md', 'docs/concepts/lifecycle.md'], ['workspaces']],
    [['sdk/typescript/README.md', 'sdk/python/README.md', 'sdk/rust/README.md', 'docs/upstream/open-orange/change.patch'], ['workspaces', 'acceptance']],
    [['site/check.ts', 'site/tools/llms.ts'], ['workspaces', 'acceptance']],
    [['infra/cache/wrangler.toml'], ['workspaces']],
    [['LICENSES/Apache-2.0.txt'], ['workspaces', 'acceptance', 'hosts']],
    // Stack templates and coding agents trigger their own E2E suites without waking Rust/VM/engines.
    [['templates/stacks/nextjs/AGENTS.md', 'templates/stacks/fastapi/stack.json'], ['workspaces', 'acceptance', 'hosts', 'stacks']],
    [['templates/coding-agents/claude/agent.json'], ['workspaces', 'acceptance', 'hosts', 'coding_agents']],
    [['cli/e2e/coding-agents-1.e2e.test.ts'], ['workspaces', 'acceptance', 'coding_agents']],
    // CLI changes reach workspaces, acceptance, and hosts (and full distros for installer/up commands).
    [['cli/src/main.ts'], ['workspaces', 'acceptance', 'hosts']],
    [['cli/src/up.ts'], ['workspaces', 'acceptance', 'hosts', 'hosts_full_distros']],
    [['cli/test/up.test.ts'], ['workspaces']],
    [['cli/e2e/cli.e2e.test.ts'], ['workspaces', 'acceptance']],
    // TypeScript compiled into the CLI, control and edge.
    [
      ['control/src/registry.ts', 'edge/src/agent.ts', 'sdk/typescript/src/index.ts', 'integrations/rivet/src/index.ts'],
      ['workspaces', 'acceptance', 'hosts'],
    ],
    [['control/src/isolation.ts'], ['gvisor', 'workspaces', 'acceptance', 'hosts']],
    [['control/e2e/gvisor-tools.e2e.test.ts'], ['gvisor', 'workspaces', 'acceptance']],
    [['sdk/python/pyproject.toml'], ['workspaces', 'acceptance', 'hosts']],
    [['sdk/rust/Cargo.toml'], ['rust', 'workspaces', 'acceptance', 'hosts']],
    [['sdk/rust/src/lib.rs', 'sdk/rust/generate.ts'], ['rust', 'workspaces', 'acceptance']],
    // The workspaces' tests and the Python SDK.
    [
      ['control/test/nodes.ts', 'control/e2e/site.e2e.test.ts', 'edge/test/agent.test.ts', 'sdk/typescript/test/fixtures/chart.cjs'],
      ['workspaces', 'acceptance'],
    ],
    [['integrations/celld/e2e/run.test.ts', 'sdk/python/hermitbox/client.py', 'tsconfig.json'], ['workspaces', 'acceptance']],
    [['biome.json'], ['workspaces']],
    // Installer/process-tools reach full distro matrix on Any host.
    [['deploy/install.sh', 'templates/process-tools/build.py'], ['workspaces', 'acceptance', 'hosts', 'hosts_full_distros']],
    [['deploy/gvisor.sh'], ['rust', 'gvisor', 'workspaces', 'acceptance', 'hosts']],
    // The daemon and its guest agent.
    [['src/main.rs', 'agent/src/kernels.rs', 'bpf/network.bpf.o', 'Cargo.lock'], ['rust', 'acceptance', 'hosts', 'engines']],
    [['src/runtime/docker.rs'], ['rust', 'gvisor', 'acceptance', 'hosts', 'engines']],
    [['tests/docker.rs'], ['rust', 'gvisor', 'engines']],
    [['src/runtime/vm/instance.rs', 'agent/src/vm_guest.rs'], ['rust', 'acceptance', 'hosts', 'vm', 'engines']],
    [['src/durable.rs', 'src/tls.rs', 'src/tree.rs'], ['rust', 'acceptance', 'hosts', 'vm', 'engines']],
    [['tests/vm.rs', 'agent/tests/vm_boot.rs'], ['rust', 'vm', 'engines']],
    [['vm-image/src/main.rs'], ['rust', 'hosts', 'vm']],
    [['tests/fixtures/workload-full.json', 'agent/examples/kernel-bench.rs'], ['rust', 'engines']],
    [['clippy.toml', 'rustfmt.toml', 'deny.toml'], ['rust']],
    // Both sides at once.
    [['src/main.rs', 'control/src/main.ts'], ['rust', 'workspaces', 'acceptance', 'hosts', 'engines']],
  ]
  for (const [files, expected] of cases) expect(suites(files), files.join(' ')).toEqual(expected)
  expect(run(['docs/guides/virtual-machines.md', 'site/src/pages/index.astro']).docs_only).toBe('true')
  expect(run(['docs/guides/virtual-machines.md', 'control/src/main.ts']).docs_only).toBe('false')
})

test('files every side reads, and files nobody named, reach every suite', () => {
  for (const file of [
    'Cargo.toml',
    'rust-toolchain.toml',
    'agent/openapi.json',
    'openapi/public.json',
    'deploy/vm/vm-bundle.json',
    'templates/vm-tools/image-inputs.json',
    'scripts/setup-bpf-toolchain.sh',
    '.github/workflows/ci.yml',
    '.github/actions/changed-suites/action.yml',
    'package.json',
    'bun.lock',
    'Dockerfile',
    'something-new/file',
  ]) {
    expect(suites([file]), file).toEqual(every)
    expect(suites(['docs/guides/virtual-machines.md', file]), file).toEqual(every)
    expect(suites(['src/main.rs', file]), file).toEqual(every)
  }
})

test('no list of files, or an empty one, reaches every suite', () => {
  expect(suites(null)).toEqual(every)
  expect(suites([])).toEqual(every)
})

test('a change that only raises the version takes the workspaces and the release, whatever it lists', () => {
  for (const files of [null, [], ['Cargo.toml', 'Cargo.lock'], ['src/main.rs']]) {
    expect(run(files, 'true')).toEqual({
      rust: 'false',
      gvisor: 'false',
      workspaces: 'true',
      acceptance: 'false',
      hosts: 'false',
      hosts_full_distros: 'false',
      vm: 'false',
      engines: 'false',
      stacks: 'false',
      coding_agents: 'false',
      docs_only: 'false',
      release: 'true',
    })
  }
  expect(suites(['docs/guides/virtual-machines.md'], 'false')).toEqual(['workspaces'])
  expect(suites(null, '')).toEqual(every)
})

type Step = {
  id?: string
  name?: string
  if?: string
  run?: string
  uses?: string
  with?: Record<string, string>
  env?: Record<string, string>
}
type Job = { if?: string; needs?: string | string[]; outputs?: Record<string, string>; steps: Step[] }
const workflow = (name: string) =>
  Bun.YAML.parse(readFileSync(join(root, '.github', 'workflows', `${name}.yml`), 'utf8')) as {
    jobs: Record<string, Job>
  }

function filtered(name: string, suite: string): string[] {
  const filter = workflow(name).jobs.changes.steps.find(({ id }) => id === 'filter')
  const globs = Bun.YAML.parse(filter?.with?.filters ?? '') as Record<string, string[]>
  expect(globs[suite]?.length, `${name}'s ${suite} filter`).toBeGreaterThan(0)
  return (globs[suite] ?? []).map((glob) => glob.replaceAll('**', 'nested/file.rs').replaceAll('*', 'named'))
}

test("every file a pull request's filter sends to VM experiments or Rootless engines, a proof sends too", () => {
  for (const file of filtered('any-host-vm', 'vm')) expect(suites([file]), file).toContain('vm')
  for (const file of filtered('engines', 'engines')) expect(suites([file]), file).toContain('engines')
})

const packages = new Map<string, { dir: string; exports: Record<string, string | Record<string, string>> }>()
for (const dir of JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).workspaces as string[]) {
  const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
  packages.set(manifest.name, { dir, exports: manifest.exports ?? {} })
}

function resolve(from: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) {
    const path = relative(root, normalize(join(root, dirname(from), specifier)))
    return existsSync(join(root, path)) ? path : undefined
  }
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
  const found = packages.get(name ?? '')
  if (!found) return undefined
  const entry = found.exports[`.${specifier.slice(name?.length ?? 0)}`]
  const target = typeof entry === 'string' ? entry : (entry?.bun ?? entry?.import)
  return target ? relative(root, normalize(join(root, found.dir, target))) : undefined
}

function imported(starts: string[]): string[] {
  const seen = new Set<string>()
  const pending = [...starts]
  while (pending.length) {
    const file = pending.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue
    const source = readFileSync(join(root, file), 'utf8')
    for (const match of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const path = resolve(file, match[1] as string)
      if (path) pending.push(path)
    }
  }
  return [...seen].sort()
}

test('the code the release builds compile and Any host signs with reaches Any host and acceptance', () => {
  const release = readFileSync(join(root, 'control/tools/release.ts'), 'utf8')
  const programs = [...release.matchAll(/\['([a-z/.-]+\.ts)', 'hermitbox[a-z-]*'\]/g)].map((m) => m[1] as string)
  expect(programs).toContain('control/src/main.ts')
  const anyHost = readFileSync(join(root, '.github/workflows/any-host.yml'), 'utf8')
  const tools = [...anyHost.matchAll(/\bbun (control\/tools\/[a-z-]+\.ts)/g)].map((m) => m[1] as string)
  expect(tools).toContain('control/tools/bundle-sign.ts')
  const files = imported([...programs, ...tools, 'control/tools/release.ts', 'deploy/image.ts'])
  expect(files.length).toBeGreaterThan(100)
  for (const file of files) expect(suites([file]), file).toEqual(expect.arrayContaining(['acceptance', 'hosts']))
})

test('the end-to-end suites and everything they import reach acceptance', () => {
  const suitesOf = (dir: string) =>
    readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .map((file) => join(dir, file))
  const files = imported([...suitesOf('control/e2e'), ...suitesOf('cli/e2e')])
  expect(files).toContain('control/test/nodes.ts')
  for (const file of files) expect(suites([file]), file).toContain('acceptance')
})

const ci = workflow('ci')
const action = Bun.YAML.parse(
  readFileSync(join(root, '.github', 'actions', 'changed-suites', 'action.yml'), 'utf8'),
) as { inputs: Record<string, { default?: string }>; outputs: Record<string, { value: string }>; runs: { steps: Step[] } }

test('the action lists the files only when asked, resolves last green main commit, and emits every suite', () => {
  const [base, files, version, parent, chosen] = action.runs.steps
  expect(action.inputs.narrow?.default).toBe('false')
  expect(action.inputs.release?.default).toBe('false')
  expect(action.inputs.workflow?.default).toBe('')
  expect(base?.id).toBe('base')
  expect(base?.if).toBe("inputs.narrow == 'true' || inputs.release == 'true'")
  expect(base?.run).toContain('scripts/changed-suites-base.py')
  expect(files?.if).toBe("inputs.narrow == 'true'")
  expect(files?.run).toContain('git diff --no-renames --name-only "$BASE" HEAD')
  expect(version?.id).toBe('version')
  expect(version?.if).toBe("inputs.release == 'true' && steps.base.outputs.base != ''")
  expect(version?.run).toBe('python3 scripts/version-only.py "$BASE" HEAD')
  expect(parent?.id).toBe('parent')
  expect(parent?.if).toBe("steps.version.outputs.version-only == 'true' && github.event_name == 'push'")
  expect(chosen?.id).toBe('suites')
  expect(chosen?.run).toBe('bash scripts/changed-suites.sh "$RUNNER_TEMP/changed-files" "$RELEASE"')
  expect(Object.keys(action.outputs).sort()).toEqual([...allOutputs, 'changed_base', 'version_raised'].sort())
})

test('CI narrows ordinary pushes, PRs, and proofs, and bypasses narrowing on Nightly/schedule/full_matrix', () => {
  const { changes } = ci.jobs
  const chosen = changes.steps.find(({ id }) => id === 'suites')
  expect(chosen?.uses).toBe('./.github/actions/changed-suites')
  expect(chosen?.with?.workflow).toBe('ci.yml')
  expect(chosen?.with?.narrow).toContain('inputs.full_matrix')
  expect(chosen?.with?.narrow).toContain("github.event_name == 'schedule'")
  expect(chosen?.with?.narrow).toContain("github.event_name == 'workflow_call'")
  for (const name of ['rust', 'gvisor', 'workspaces', 'docs_only', 'acceptance', 'stacks', 'coding_agents', 'release', 'changed_base'])
    expect(changes.outputs?.[name]).toBe(`\${{ steps.suites.outputs.${name} }}`)
  expect(changes.outputs?.version_raised).toBe("${{ steps.suites.outputs.version_raised || 'false' }}")
})

test("CI's proof and main's push ask whether the change is only a version, and take scope release", () => {
  const { changes } = ci.jobs
  const chosen = changes.steps.find(({ id }) => id === 'suites')
  expect(chosen?.with?.release?.replace(/\s+/g, ' ')).toBe(
    "${{ !(inputs.full_matrix || github.event_name == 'schedule' || github.event_name == 'workflow_call') && (steps.scope.outputs.scope == 'proof' || (steps.scope.outputs.scope == 'full' && github.event_name == 'push' && github.ref == 'refs/heads/main')) }}",
  )
  expect(changes.outputs?.scope).toBe(
    "${{ steps.suites.outputs.release == 'true' && 'release' || steps.scope.outputs.scope }}",
  )
  expect((changes as Job & { permissions?: Record<string, string> }).permissions?.actions).toBe('write')
  const release = "needs.changes.outputs.release == 'true'"
  const runs = ci.jobs.test.steps.filter((step) => step.if?.includes(release))
  const commands = runs.map((step) => step.run ?? '').join('\n')
  expect(commands).toContain('cargo build --locked --manifest-path vm-image/Cargo.toml')
  expect(commands).toContain('cargo package --locked --no-verify --manifest-path sdk/rust/Cargo.toml')
  expect(commands).toContain('cargo test --locked --lib protocol::schema')
  expect(commands).toContain('cargo test --locked -p hermitbox-agent --test schema')
  const acceptance = ci.jobs.acceptance as Job & { with?: Record<string, string> }
  expect(acceptance.with?.build_only).toBe("${{ needs.changes.outputs.scope == 'release' }}")
  expect(ci.jobs.image).toBeUndefined()
  const control = ci.jobs.control.steps.map((step) => step.run ?? '').join('\n')
  expect(control).toContain('bun run release:build')
  expect(control).toContain('bun run check')
  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<string, string>
  for (const check of ['release:check', 'openapi:check', 'docs:check']) expect(scripts.check).toContain(`bun run ${check}`)
})

test('Rust-only and workspace-only jobs skip cleanly while gVisor runs on its files and Nightly', () => {
  expect(ci.jobs['host-tests'].if).toContain("needs.changes.outputs.rust == 'true'")
  expect(ci.jobs.kernels.if).toContain("needs.changes.outputs.rust == 'true'")
  expect(ci.jobs['supply-chain'].if).toContain("needs.changes.outputs.rust == 'true'")
  expect(ci.jobs.control.if).toContain("needs.changes.outputs.workspaces == 'true'")
  expect(ci.jobs.gvisor.if).toContain("needs.changes.outputs.scope != 'quick'")
  expect(ci.jobs.gvisor.if).toContain("needs.changes.outputs.gvisor == 'true'")
  expect(ci.jobs.gvisor.if).toContain("needs.changes.outputs.full_matrix == 'true'")
  const cargoNextest = ci.jobs.test.steps.find((step) => step.run?.includes('cargo nextest run'))
  expect(cargoNextest?.if).toContain("needs.changes.outputs.rust == 'true'")
})
