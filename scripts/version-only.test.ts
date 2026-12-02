// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * scripts/version-only.py, which says whether a change only raises the release version, on real
 * git history built from this tree's own version files: a whole release is version-only, and a
 * version file with any other edit, a field left behind or moved elsewhere, or any other file
 * beside them is not. Also the changed-suites action's question to main about the parent's four
 * push workflows, run against canned API answers. What a version-only change then runs is
 * changed-suites.test.ts's, worker-scope.test.ts's and ci-aggregate.test.ts's.
 */
import { afterAll, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const root = join(import.meta.dir, '..')
const script = join(root, 'scripts', 'version-only.py')
type Field = { path: string; pattern: string; form: 'version' | 'minor'; required: boolean }
const fields = JSON.parse(Bun.spawnSync(['python3', script, '--fields']).stdout.toString()) as Field[]
const paths = [...new Set(fields.map((field) => field.path))]
const required = [...new Set(fields.filter((field) => field.required).map((field) => field.path))]
const optional = paths.filter((path) => !required.includes(path))

const current = /^\[workspace\.package\]\nversion = "([^"]+)"$/m.exec(readFileSync(join(root, 'Cargo.toml'), 'utf8'))?.[1] ?? ''
const [major, minor] = current.split('.').map(Number)
const next = `${major}.${(minor ?? 0) + 1}.0`
const short = (version: string) => version.split('.').slice(0, 2).join('.')

const scratch = mkdtempSync(join(tmpdir(), 'hermitbox-version-only-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function git(dir: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
  )
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return result.stdout.toString().trim()
}

let repos = 0
/** A repository whose first commit holds this tree's version files and two others. */
function repository() {
  const dir = join(scratch, `repo-${repos++}`)
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  for (const path of [...paths, 'README.md', 'src/main.rs']) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(root, path), join(dir, path))
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'Base')
  return dir
}

const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8')
function edit(dir: string, path: string, change: (text: string) => string) {
  const before = read(dir, path)
  const after = change(before)
  expect(after, path).not.toBe(before)
  writeFileSync(join(dir, path), after)
}

const image = (version: string) => `ghcr.io/hermitbox/hermitbox:${version}`
/** What a release changes, written out here apart from the script's own patterns. */
const raises: Record<string, (text: string, to: string) => string> = {
  'Cargo.toml': (text, to) =>
    text
      .replace(`[workspace.package]\nversion = "${current}"`, `[workspace.package]\nversion = "${to}"`)
      .replace(`path = "agent", version = "${short(current)}"`, `path = "agent", version = "${short(to)}"`),
  'Cargo.lock': (text, to) => lock(text, to),
  'vm-image/Cargo.lock': (text, to) => lock(text, to),
  'sdk/typescript/package.json': (text, to) => text.replace(`"version": "${current}",`, `"version": "${to}",`),
  'sdk/python/pyproject.toml': (text, to) =>
    text.replace(`name = "hermitbox"\nversion = "${current}"`, `name = "hermitbox"\nversion = "${to}"`),
  'sdk/rust/Cargo.toml': (text, to) =>
    text.replace(`name = "hermitbox"\nversion = "${current}"`, `name = "hermitbox"\nversion = "${to}"`),
  'sdk/rust/Cargo.lock': (text, to) =>
    text.replace(`name = "hermitbox"\nversion = "${current}"`, `name = "hermitbox"\nversion = "${to}"`),
  'control/src/generated/release.ts': (text, to) =>
    text.replace(`HERMITBOX_VERSION = '${current}'`, `HERMITBOX_VERSION = '${to}'`),
  'docs/integrations/github-actions.md': (text, to) => text.replace(`action@v${current}`, `action@v${to}`),
  'agent/openapi.json': (text, to) =>
    text.replace(
      `"title": "hermitbox sandbox agent",\n    "version": "${current}"`,
      `"title": "hermitbox sandbox agent",\n    "version": "${to}"`,
    ),
  'bun.lock': (text, to) =>
    text.replace(
      `"sdk/typescript": {\n      "name": "hermitbox",\n      "version": "${current}",`,
      `"sdk/typescript": {\n      "name": "hermitbox",\n      "version": "${to}",`,
    ),
  'docs/hosting/index.md': (text, to) => text.replace(`by version, \`${current}\``, `by version, \`${to}\``),
  ...Object.fromEntries(
    [
      'docs/get-started/quickstart.md',
      'docs/get-started/typescript.md',
      'docs/get-started/python.md',
      'sdk/typescript/README.md',
      'sdk/python/README.md',
    ].map((path) => [path, sdk]),
  ),
}
/** The SDK assets' download URLs: the release tag and the file name both carry the version. */
function sdk(text: string, to: string) {
  return text.replaceAll(`download/v${current}/hermitbox-${current}`, `download/v${to}/hermitbox-${to}`)
}
function lock(text: string, to: string) {
  let out = text
  for (const name of ['hermitboxd', 'hermitbox-agent'])
    out = out.replace(`name = "${name}"\nversion = "${current}"`, `name = "${name}"\nversion = "${to}"`)
  return out
}
const raise = (path: string, text: string, to = next) =>
  (raises[path] ?? ((body: string) => body.replaceAll(image(current), image(to))))(text, to)

/** The repository, with the given files raised to a version and committed, and its answer. */
function release(dir: string, files = required, to = next) {
  for (const path of files) edit(dir, path, (text) => raise(path, text, to))
  return commit(dir)
}
function commit(dir: string) {
  git(dir, 'commit', '-q', '-am', 'Change')
  return classify(dir)
}
function classify(dir: string, base = 'HEAD^1', head = 'HEAD') {
  const output = join(dir, '.output')
  writeFileSync(output, '')
  const result = Bun.spawnSync(['python3', script, base, head], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output } })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  // The same answer on stdout and in the step's outputs.
  expect(readFileSync(output, 'utf8')).toBe(result.stdout.toString())
  return { answer: result.stdout.toString(), why: result.stderr.toString() }
}
const yes = (version = next) => `version-only=true\nversion=${version}\n`
const no = 'version-only=false\nversion=\n'

test('the fields are where this tree keeps its version', () => {
  expect(current).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/)
  // What PR 16 raised, and what it left behind that a version-only change must raise too.
  for (const path of [
    'Cargo.toml',
    'Cargo.lock',
    'vm-image/Cargo.lock',
    'sdk/typescript/package.json',
    'sdk/python/pyproject.toml',
    'sdk/rust/Cargo.toml',
    'sdk/rust/Cargo.lock',
    'control/src/generated/release.ts',
    'docs/integrations/github-actions.md',
    'agent/openapi.json',
    'docker-compose.yml',
    'deploy/platforms/fly/fly.toml',
    'deploy/platforms/koyeb/template.md',
    'deploy/platforms/railway/template.md',
    'deploy/platforms/coolify/compose.yaml',
    'docs/get-started/quickstart.md',
    'docs/get-started/typescript.md',
    'docs/get-started/python.md',
    'sdk/typescript/README.md',
    'sdk/python/README.md',
  ])
    expect(required, path).toContain(path)
  // Every field matches this tree, at its version: the script's patterns, read as JavaScript's.
  for (const field of fields) {
    const found = [...read(root, field.path).matchAll(new RegExp(field.pattern, 'gm'))].map((match) => match[1])
    expect(found.length, `${field.path} ${field.pattern}`).toBeGreaterThan(0)
    for (const value of found) expect(value, field.path).toBe(field.form === 'minor' ? short(current) : current)
  }
})

test('every file that names the release image or Action by version is a version field', () => {
  const named = Bun.spawnSync(
    ['git', 'grep', '-lE', String.raw`ghcr\.io/hermitbox/hermitbox:[0-9]|hermitbox/hermitbox/action@v[0-9]`],
    { cwd: root },
  )
  const files = named.stdout.toString().trim().split('\n')
  expect(files.length).toBeGreaterThan(5)
  for (const file of files) expect(paths, file).toContain(file)
})

test('a whole release is version-only', () => {
  expect(release(repository())).toEqual({ answer: yes(), why: '' })
  // The optional fields may move with it, to the same version.
  expect(release(repository(), paths).answer).toBe(yes())
  // A patch release keeps the agent requirement's major.minor where it was.
  const patch = `${current.split('.').slice(0, 2).join('.')}.${Number(current.split('.')[2]) + 1}`
  expect(release(repository(), required, patch).answer).toBe(yes(patch))
})

test('a release that leaves a required field behind is not version-only', () => {
  for (const path of required) {
    const { answer, why } = release(repository(), required.filter((other) => other !== path))
    expect(answer, path).toBe(no)
    expect(why, path).toContain(path)
  }
})

test('a version file with any other edit is not version-only', () => {
  const edits: [string, (text: string) => string][] = [
    ['Cargo.toml', (text) => `${text}\n# another line\n`],
    ['Cargo.lock', (text) => text.replace('# It is not intended', '# It is never intended')],
    ['sdk/typescript/package.json', (text) => text.replace('"type": "module"', '"type": "commonjs"')],
    ['docker-compose.yml', (text) => text.replace('hermitbox:', 'hermitbox-other:')],
    ['agent/openapi.json', (text) => text.replace('"openapi": "3.1.0"', '"openapi": "3.1.1"')],
    ['docs/hosting/index.md', (text) => text.replace('The templates', 'These templates')],
  ]
  for (const [path, change] of edits) {
    const dir = repository()
    for (const file of required) edit(dir, file, (text) => raise(file, text))
    edit(dir, path, change)
    const { answer, why } = commit(dir)
    expect(answer, path).toBe(no)
    expect(why, path).toContain(path)
  }
})

test('a field moved anywhere but the new version is not version-only', () => {
  const elsewhere = `${major}.${(minor ?? 0) + 2}.0`
  for (const path of ['sdk/python/pyproject.toml', 'docs/hosting/container.md', 'bun.lock']) {
    const dir = repository()
    for (const file of required) if (file !== path) edit(dir, file, (text) => raise(file, text))
    edit(dir, path, (text) => raise(path, text, elsewhere))
    expect(commit(dir).answer, path).toBe(no)
  }
  // The other fields raised but Cargo.toml's version kept: no release.
  const kept = repository()
  for (const file of required.filter((path) => path !== 'Cargo.toml')) edit(kept, file, (text) => raise(file, text))
  expect(commit(kept).why).toContain('Cargo.toml stays at')
  // Not a release version at all.
  expect(release(repository(), required, `${next}+build`).answer).toBe(no)
})

test('a release mixed with any other change is not version-only', () => {
  for (const other of ['src/main.rs', 'README.md']) {
    const dir = repository()
    for (const file of required) edit(dir, file, (text) => raise(file, text))
    edit(dir, other, (text) => `${text}\n`)
    const { answer, why } = commit(dir)
    expect(answer, other).toBe(no)
    expect(why, other).toContain(`${other} holds no version field`)
  }
  // A new file beside it, a version file removed or made executable.
  const added = repository()
  for (const file of required) edit(added, file, (text) => raise(file, text))
  writeFileSync(join(added, 'NOTES.md'), 'new\n')
  git(added, 'add', 'NOTES.md')
  expect(commit(added).answer).toBe(no)
  const removed = repository()
  for (const file of required) edit(removed, file, (text) => raise(file, text))
  git(removed, 'rm', '-q', 'docs/get-started/install.md')
  expect(commit(removed).why).toContain('docs/get-started/install.md is added, removed or changes its mode')
  const executable = repository()
  for (const file of required) edit(executable, file, (text) => raise(file, text))
  chmodSync(join(executable, 'docker-compose.yml'), 0o755)
  expect(commit(executable).why).toContain('docker-compose.yml is added, removed or changes its mode')
})

test('nothing changed, or a history git cannot read, is not version-only', () => {
  const dir = repository()
  expect(classify(dir, 'HEAD', 'HEAD').answer).toBe(no)
  const { answer, why } = classify(dir, 'not-a-revision')
  expect(answer).toBe(no)
  expect(why).toContain('git diff')
})

type Action = { runs: { steps: { id?: string; run?: string; env?: Record<string, string> }[] } }
const action = Bun.YAML.parse(readFileSync(join(root, '.github/actions/changed-suites/action.yml'), 'utf8')) as Action
const parent = action.runs.steps.find((step) => step.id === 'parent')
const paths4 = ['ci', 'any-host', 'any-host-vm', 'engines'].map((name) => `.github/workflows/${name}.yml`)
const sha = 'a'.repeat(40)
const repo = 'hermitbox/hermitbox'
type Run = { id: number; path: string; status?: string; conclusion?: string | null; head_sha?: string; head_branch?: string; event?: string; repo?: string }
const run = ({ id, path, status = 'completed', conclusion = 'success', head_sha = sha, head_branch = 'main', event = 'push', repo: from = repo }: Run) => ({
  id,
  path,
  status,
  conclusion,
  head_sha,
  head_branch,
  event,
  repository: { full_name: repo },
  head_repository: { full_name: from },
})

/** The parent step's answer, with `gh` answering the given runs, or failing without them. */
function passed(runs: ReturnType<typeof run>[] | null) {
  const dir = mkdtempSync(join(scratch, 'gh-'))
  writeFileSync(join(dir, 'runs.json'), JSON.stringify({ total_count: runs?.length ?? 0, workflow_runs: runs ?? [] }))
  writeFileSync(join(dir, 'gh'), runs ? `#!/bin/sh\ncat '${dir}/runs.json'\n` : '#!/bin/sh\nexit 1\n')
  chmodSync(join(dir, 'gh'), 0o755)
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', parent?.run ?? 'exit 1'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BASE: sha, REPOSITORY: repo, GITHUB_OUTPUT: output },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return readFileSync(output, 'utf8')
}

test("main takes a version alone only after the parent's four push workflows passed", () => {
  expect(parent?.env?.BASE).toBe('${{ steps.base.outputs.base }}')
  const green = paths4.map((path, i) => run({ id: 10 + i, path }))
  expect(passed(green)).toBe('passed=true\n')
  // One missing, failed, cancelled or still running: the suites run.
  expect(passed(green.slice(1))).toBe('passed=false\n')
  for (const [status, conclusion] of [['completed', 'failure'], ['completed', 'cancelled'], ['in_progress', null]] as const)
    expect(passed([...green.slice(1), run({ id: 20, path: paths4[0] as string, status, conclusion })])).toBe('passed=false\n')
  // The newest run of each decides: a later failure outweighs an earlier pass, and the reverse.
  expect(passed([...green, run({ id: 30, path: paths4[2] as string, conclusion: 'failure' })])).toBe('passed=false\n')
  expect(passed([run({ id: 1, path: paths4[2] as string, conclusion: 'failure' }), ...green])).toBe('passed=true\n')
  // Another commit's, branch's, event's or repository's runs are no answer.
  for (const other of [{ head_sha: 'b'.repeat(40) }, { head_branch: 'k1' }, { event: 'workflow_dispatch' }, { repo: 'fork/hermitbox' }])
    expect(passed([...green.slice(1), run({ id: 40, path: paths4[0] as string, ...other })]), JSON.stringify(other)).toBe('passed=false\n')
  // The API failing is a no.
  expect(passed(null)).toBe('passed=false\n')
})
