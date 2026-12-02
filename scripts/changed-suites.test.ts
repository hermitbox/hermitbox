// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * CI's choice of suites from the files a change touches (scripts/changed-suites.sh and the
 * changed-suites action that runs it), and the wiring around it in ci.yml: only a worker branch's
 * quick push and proof and a pull request narrow the suites, a narrowed CI job still reports
 * success, and every other run takes everything. What the script says a file reaches is held to
 * what reads it: VM experiments' and Rootless engines' pull-request filters, and the imports of the
 * code the release builds compile and the end-to-end suites run. A change that only raises the
 * version (version-only.test.ts) takes the release's set instead, whatever its files. The other
 * workflows' wiring is worker-scope.test.ts's.
 */
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative } from 'node:path'

const root = join(import.meta.dir, '..')
const names = ['rust', 'workspaces', 'acceptance', 'hosts', 'vm', 'engines'] as const
type Suite = (typeof names)[number]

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
    ) as Record<Suite | 'release', string>
  } finally {
    rmSync(dir, { recursive: true })
  }
}

/** The suites a list of files reaches, by name, when the change is more than a version. */
function suites(files: string[] | null, release?: string): Suite[] {
  const answer = run(files, release)
  expect(Object.keys(answer).sort()).toEqual([...names, 'release'].sort())
  for (const value of Object.values(answer)) expect(['true', 'false']).toContain(value)
  expect(answer.release).toBe('false')
  return names.filter((name) => answer[name] === 'true')
}

const every = [...names]

test('a change reaches the suites that read its files', () => {
  const cases: [string[], Suite[]][] = [
    // Prose: the workspaces' checks alone.
    [['docs/guides/virtual-machines.md', 'docs/fleet.md', 'AGENTS.md', 'CONTRIBUTING.md'], ['workspaces']],
    // Prose the installed product runs or carries, or that acceptance checks.
    [['README.md'], ['workspaces', 'acceptance', 'hosts']],
    [
      ['docs/integrations/github-actions.md', 'docs/integrations/rivet.md', 'docs/licences/micromamba-builder.json'],
      ['workspaces', 'acceptance', 'hosts'],
    ],
    [['docs/get-started/quickstart.md', 'docs/get-started/typescript.md', 'docs/get-started/rust.md', 'docs/guides/webhooks.md'], ['workspaces', 'acceptance', 'hosts']],
    [['docs/get-started/install.md', 'docs/concepts/lifecycle.md'], ['workspaces']],
    [['docs/reference/capabilities.md', 'sdk/typescript/README.md', 'sdk/python/README.md', 'sdk/rust/README.md'], ['workspaces', 'acceptance']],
    [['docs/upstream/open-orange/change.patch'], ['workspaces', 'acceptance']],
    // The docs site, Cloudflare Workers under infra/, REUSE.toml and LICENSES/.
    [['site/check.ts', 'site/tools/llms.ts', 'site/README.md'], ['workspaces', 'acceptance']],
    [['infra/docs/src/index.ts', 'infra/cache/wrangler.toml', 'REUSE.toml'], ['workspaces']],
    [['LICENSES/Apache-2.0.txt'], ['workspaces', 'acceptance', 'hosts']],
    // Prose inside another directory may be a template's file: every suite but cargo's.
    [['templates/stacks/nextjs/AGENTS.md'], ['workspaces', 'acceptance', 'hosts', 'vm', 'engines']],
    // TypeScript compiled into the CLI, control and edge.
    [
      ['control/src/registry.ts', 'edge/src/agent.ts', 'sdk/typescript/src/index.ts', 'integrations/rivet/src/index.ts'],
      ['workspaces', 'acceptance', 'hosts'],
    ],
    [['sdk/python/pyproject.toml'], ['workspaces', 'acceptance', 'hosts']],
    [['sdk/rust/Cargo.toml'], ['rust', 'workspaces', 'acceptance', 'hosts']],
    [['sdk/rust/src/lib.rs', 'sdk/rust/generate.ts'], ['rust', 'workspaces', 'acceptance']],
    // The workspaces' tests, which the end-to-end suites import, and the Python SDK.
    [
      ['control/test/nodes.ts', 'control/e2e/site.e2e.test.ts', 'edge/test/agent.test.ts', 'sdk/typescript/test/fixtures/chart.cjs'],
      ['workspaces', 'acceptance'],
    ],
    [['integrations/celld/e2e/run.test.ts', 'sdk/python/hermitbox/client.py', 'tsconfig.json'], ['workspaces', 'acceptance']],
    [['biome.json'], ['workspaces']],
    // The daemon and its guest agent.
    [['src/main.rs', 'agent/src/kernels.rs', 'bpf/network.bpf.o', 'Cargo.lock'], ['rust', 'acceptance', 'hosts', 'engines']],
    [['src/runtime/vm/instance.rs', 'agent/src/vm_guest.rs'], ['rust', 'acceptance', 'hosts', 'vm', 'engines']],
    [['tests/vm.rs', 'agent/tests/vm_boot.rs'], ['rust', 'vm', 'engines']],
    [['vm-image/src/main.rs'], ['rust', 'hosts', 'vm']],
    [['tests/docker.rs', 'tests/fixtures/workload-full.json', 'agent/examples/kernel-bench.rs'], ['rust', 'engines']],
    [['clippy.toml', 'rustfmt.toml', 'deny.toml'], ['rust']],
    // Both sides at once.
    [['src/main.rs', 'control/src/main.ts'], ['rust', 'workspaces', 'acceptance', 'hosts', 'engines']],
  ]
  for (const [files, expected] of cases) expect(suites(files), files.join(' ')).toEqual(expected)
})

test('files every side reads, and files nobody named, reach every suite', () => {
  for (const file of [
    'Cargo.toml',
    'rust-toolchain.toml',
    'agent/openapi.json',
    'openapi/public.json',
    'cli/src/main.ts',
    'deploy/install.sh',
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
      workspaces: 'true',
      acceptance: 'false',
      hosts: 'false',
      vm: 'false',
      engines: 'false',
      release: 'true',
    })
  }
  // Anything but true is a change like any other.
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

/** Paths a pull-request filter's globs name, made concrete: `**` and `*` each become a name. */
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

/** Workspace packages by name, for imports such as `hermitbox` or `hermitbox/ai`. */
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

/** Every file of this repository the given files import, theirs included, transitively. */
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
  // release.ts's own list of the programs it compiles, as [source, name] pairs.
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

test('the action lists the files only when asked, and says every suite', () => {
  const [base, files, version, parent, chosen] = action.runs.steps
  expect(action.inputs.narrow?.default).toBe('false')
  expect(action.inputs.release?.default).toBe('false')
  expect(base?.id).toBe('base')
  expect(base?.if).toBe("inputs.narrow == 'true' || inputs.release == 'true'")
  // A pull request and a push to main against their parent; anything else against where its
  // branch left main.
  expect(base?.run).toContain('[ "$EVENT" = pull_request ] || [ "$EVENT:$REF" = push:refs/heads/main ]')
  expect(base?.run).toContain("base=$(git rev-parse --verify --quiet 'HEAD^1')")
  expect(base?.run).toContain('git merge-base HEAD FETCH_HEAD')
  expect(files?.if).toBe("inputs.narrow == 'true'")
  // A moved file counts at both its paths, so moving one out of a suite's reach still reaches it.
  expect(files?.run).toContain('git diff --no-renames --name-only "$BASE" HEAD')
  // The same base decides whether the change is only a version, and main also asks its parent.
  expect(version?.id).toBe('version')
  expect(version?.if).toBe("inputs.release == 'true' && steps.base.outputs.base != ''")
  expect(version?.run).toBe('python3 scripts/version-only.py "$BASE" HEAD')
  expect(parent?.id).toBe('parent')
  expect(parent?.if).toBe("steps.version.outputs.version-only == 'true' && github.event_name == 'push'")
  expect(chosen?.id).toBe('suites')
  expect(chosen?.run).toBe('bash scripts/changed-suites.sh "$RUNNER_TEMP/changed-files" "$RELEASE"')
  expect(chosen?.env?.RELEASE?.replace(/\s+/g, ' ')).toBe(
    "${{ steps.version.outputs.version-only == 'true' && (github.event_name != 'push' || steps.parent.outputs.passed == 'true') }}",
  )
  expect(Object.keys(action.outputs).sort()).toEqual([...names, 'release'].sort())
  for (const name of [...names, 'release'])
    expect(action.outputs[name]?.value).toBe(`\${{ steps.suites.outputs.${name} }}`)
})

test("only CI's quick worker push and proof and a pull request read the changed files", () => {
  const { changes } = ci.jobs
  const chosen = changes.steps.find(({ id }) => id === 'suites')
  expect(chosen?.uses).toBe('./.github/actions/changed-suites')
  expect(chosen?.with?.narrow?.replace(/\s+/g, ' ')).toBe(
    "${{ steps.scope.outputs.scope == 'quick' || steps.scope.outputs.scope == 'proof' || github.event_name == 'pull_request' }}",
  )
  // Not narrowed, the action leaves no list, and no list reaches every suite: every other run takes all.
  for (const name of ['rust', 'workspaces', 'acceptance', 'release'])
    expect(changes.outputs?.[name]).toBe(`\${{ steps.suites.outputs.${name} }}`)
})

test("CI's proof and main's push ask whether the change is only a version, and take scope release", () => {
  const { changes } = ci.jobs
  const chosen = changes.steps.find(({ id }) => id === 'suites')
  expect(chosen?.with?.release?.replace(/\s+/g, ' ')).toBe(
    "${{ steps.scope.outputs.scope == 'proof' || steps.scope.outputs.scope == 'full' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
  )
  expect(changes.outputs?.scope).toBe(
    "${{ steps.suites.outputs.release == 'true' && 'release' || steps.scope.outputs.scope }}",
  )
  // Main's push reads its parent's runs.
  expect((changes as Job & { permissions?: Record<string, string> }).permissions?.actions).toBe('read')
  // The release's Rust: the toolchain and cache, the VM image helper's lockfile and build, the schemas.
  const release = "needs.changes.outputs.release == 'true'"
  const runs = ci.jobs.test.steps.filter((step) => step.if?.includes(release))
  expect(runs.map((step) => step.name ?? step.uses?.split('@')[0])).toEqual([
    'Rust from rust-toolchain.toml',
    "The Dockerfile's Rust is the same",
    './.github/actions/rust-build-cache',
    "Check the VM image helper's lockfile",
    "Check the Rust SDK's lockfile",
    'The VM image helper builds from its lockfile',
    'The committed schemas are what the types and the version say',
  ])
  const commands = runs.map((step) => step.run ?? '').join('\n')
  expect(commands).toContain('cargo build --locked --manifest-path vm-image/Cargo.toml')
  expect(commands).toContain('cargo package --locked --no-verify --manifest-path sdk/rust/Cargo.toml')
  expect(commands).toContain('cargo test --locked --lib protocol::schema')
  expect(commands).toContain('cargo test --locked -p hermitbox-agent --test schema')
  // Nothing of the Rust suites runs for it: every other Rust step asks for the Rust suites alone.
  for (const step of ci.jobs.test.steps.filter((step) => step.if?.includes('outputs.rust') && !step.if.includes(release)))
    expect(step.if, step.name).not.toContain('release')
  // Acceptance runs its build alone, and the arm64 image builds only for a pull request.
  const acceptance = ci.jobs.acceptance as Job & { with?: Record<string, string> }
  expect(acceptance.with?.build_only).toBe("${{ needs.changes.outputs.scope == 'release' }}")
  expect(ci.jobs.image.if).not.toContain('release')
  // The workspaces' checks run in full: release:check, openapi:check, docs:check and the CLI's build.
  const control = ci.jobs.control.steps.map((step) => step.run ?? '').join('\n')
  expect(control).toContain('bun run release:build')
  expect(control).toContain('bun run check')
  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<string, string>
  for (const check of ['release:check', 'openapi:check', 'docs:check']) expect(scripts.check).toContain(`bun run ${check}`)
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

test("a proof runs the gvisor tier when it reaches Rust, and acceptance when it reaches that", () => {
  const gvisor = ci.jobs.test.steps.filter((step) => step.if?.includes('HERMITBOX_TEST_GVISOR') || /gVisor|gvisor tier/.test(step.name ?? ''))
  expect(gvisor.length).toBe(3)
  for (const step of gvisor) {
    expect(step.if, step.name).toContain("needs.changes.outputs.scope != 'quick'")
    expect(step.if, step.name).toContain("needs.changes.outputs.rust == 'true'")
  }
  expect(ci.jobs.acceptance.if?.replace(/\s+/g, ' ')).toBe(
    "needs.changes.outputs.code == 'true' && (needs.changes.outputs.scope == 'full' || " +
      "needs.changes.outputs.scope == 'release' || " +
      "needs.changes.outputs.scope == 'proof' && needs.changes.outputs.acceptance == 'true')",
  )
})
