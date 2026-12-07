// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox example` lists the examples and writes one as a project of its own, with no daemon
 * and no credentials; and the pack built into the CLI holds every file git has for each example,
 * with what it reaches elsewhere in the repository under `hermitbox/`. */
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { EXAMPLES } from '../src/example.ts'
import {
  packExamples,
  readmeFacts,
  repoPathOf,
  VENDOR_DIR,
} from '../src/example-pack.ts'

const main = new URL('../src/main.ts', import.meta.url).pathname
const root = new URL('../../', import.meta.url).pathname

async function cli(cwd: string, ...args: string[]) {
  // No credentials and no home: nothing here may need a daemon or a saved key.
  const child = Bun.spawn([process.execPath, main, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent' },
  })
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, out, err }
}

const scratch = () => mkdtempSync(join(tmpdir(), 'hermitbox-example-'))

test('example and examples list every example with what it gives, one line each', async () => {
  const names = readdirSync(join(root, 'examples'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  expect(EXAMPLES.map(({ name }) => name)).toEqual(names.sort())
  for (const command of ['example', 'examples']) {
    const { code, out, err } = await cli(scratch(), command)
    expect({ code, err }).toEqual({ code: 0, err: '' })
    for (const { name, summary } of EXAMPLES)
      expect(out).toMatch(
        new RegExp(
          `^  ${name} +${summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
          'm',
        ),
      )
  }
})

test('each README says in one line what you get, and how to run it', () => {
  for (const { name, summary, next } of EXAMPLES) {
    expect(summary.length, name).toBeGreaterThan(20)
    expect(summary.length, name).toBeLessThanOrEqual(90)
    expect(next.length, name).toBeGreaterThan(0)
    expect(next.length, name).toBeLessThanOrEqual(5)
    // The CLI prints its own `cd`; the README's commands run from the example's directory.
    expect(next.join('\n'), name).not.toMatch(/\bcd |examples\//)
  }
  expect(
    readmeFacts(
      '<!-- x -->\n# T\n\nWhat you [get](u), `here`.\n\n## Run it yourself\n\nText.\n\n```sh\na\nb  # c\n```\n',
    ),
  ).toEqual({ summary: 'What you get, here', next: ['a', 'b  # c'] })
})

test('example <name> writes a project that stands alone into ./<name>, then says how to run it', async () => {
  const cwd = scratch()
  const { code, out, err } = await cli(cwd, 'example', 'postgres')
  expect({ code, err }).toEqual({ code: 0, err: '' })
  const postgres = EXAMPLES.find(({ name }) => name === 'postgres')
  if (!postgres) throw new Error('no postgres example')
  expect(out).toContain(
    `Wrote the postgres example from Hermitbox ${HERMITBOX_VERSION} to postgres`,
  )
  expect(out).toContain(
    ['  cd postgres', ...postgres.next.map((line) => `  ${line}`)].join('\n'),
  )
  const dir = join(cwd, 'postgres')
  for (const file of postgres.files)
    expect(existsSync(join(dir, file.path)), file.path).toBe(true)
  expect(readFileSync(join(dir, 'src/limits.ts'), 'utf8')).toContain(
    `'../${VENDOR_DIR}/control/src/durations.ts'`,
  )
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toContain(
    `bun install --cwd ./${VENDOR_DIR}/integrations/postgres`,
  )
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain(
    `https://github.com/hermitbox/hermitbox/blob/v${HERMITBOX_VERSION}/docs/showcases/get-your-own-postgres.md`,
  )
  // Every relative import in the example's code resolves inside the project; what it took from
  // the repository keeps the repository's layout under hermitbox/.
  for (const file of postgres.files.filter(
    ({ path }) => path.endsWith('.ts') && !path.startsWith(`${VENDOR_DIR}/`),
  ))
    for (const [, reference] of (file.text ?? '').matchAll(
      /from '(\.\.?\/[^'$]+)'/g,
    ))
      expect(
        existsSync(join(dir, file.path, '..', reference as string)),
        `${file.path}: ${reference}`,
      ).toBe(true)
})

test('example writes into the directory given, bytes and modes kept, and the SDK at this version', async () => {
  const cwd = scratch()
  const { code } = await cli(cwd, 'example', 'app-builder', 'nested/here')
  expect(code).toBe(0)
  const dir = join(cwd, 'nested/here')
  expect(readFileSync(join(dir, 'public/og.png'))).toEqual(
    readFileSync(join(root, 'examples/app-builder/public/og.png')),
  )
  expect(statSync(join(dir, 'host/deploy.sh')).mode & 0o111).toBe(
    statSync(join(root, 'examples/app-builder/host/deploy.sh')).mode & 0o111,
  )
  expect(
    JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies
      .hermitbox,
  ).toBe(HERMITBOX_VERSION)
  // An empty directory that already exists is fine.
  const empty = join(cwd, 'empty')
  mkdirSync(empty)
  expect((await cli(cwd, 'example', 'ai-vercel', 'empty')).code).toBe(0)
  expect(existsSync(join(empty, 'read-project.ts'))).toBe(true)
})

test('example refuses a directory that is not empty, and writes nothing', async () => {
  const cwd = scratch()
  mkdirSync(join(cwd, 'box'))
  writeFileSync(join(cwd, 'box', 'mine.txt'), 'kept')
  const { code, out, err } = await cli(cwd, 'example', 'box')
  expect({ code, out }).toEqual({ code: 1, out: '' })
  expect(err).toContain('box is not empty')
  expect(readdirSync(join(cwd, 'box'))).toEqual(['mine.txt'])
  writeFileSync(join(cwd, 'file'), '')
  expect((await cli(cwd, 'example', 'box', 'file')).err).toContain(
    'file is a file',
  )
})

test('an unknown example says so and points at the list', async () => {
  const cwd = scratch()
  const { code, out, err } = await cli(cwd, 'example', 'frobnicate')
  expect({ code, out }).toEqual({ code: 1, out: '' })
  expect(err).toContain(
    "Unknown example: frobnicate. Run 'hermitbox examples' to list them.",
  )
  expect(readdirSync(cwd)).toEqual([])
})

test('the pack holds what git has for each example, and nothing it ignores', () => {
  const git = spawnSync('git', ['ls-files', '-z', 'examples'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (git.status !== 0) return // A source tree without git: nothing to compare with.
  const tracked = new Set(git.stdout.split('\0').filter(Boolean))
  for (const { name, files } of EXAMPLES) {
    const own = files.filter(({ path }) => !path.startsWith(`${VENDOR_DIR}/`))
    const packed = own.map(({ path }) => repoPathOf(name, path)).sort()
    const listed = [...tracked]
      .filter((path) => path.startsWith(`examples/${name}/`))
      .sort()
    expect(packed, name).toEqual(listed)
    const vendored = files.filter(({ path }) =>
      path.startsWith(`${VENDOR_DIR}/`),
    )
    if (vendored.length === 0) continue
    const all = spawnSync(
      'git',
      [
        'ls-files',
        '-z',
        '--',
        ...vendored.map(({ path }) => repoPathOf(name, path)),
      ],
      { cwd: root, encoding: 'utf8' },
    )
    expect(all.stdout.split('\0').filter(Boolean).length, name).toBe(
      vendored.length,
    )
  }
})

/** The sources the Dockerfile's `javascript` stage copies, where it compiles the CLI. */
function javascriptStage() {
  const sources: string[] = []
  let inStage = false
  for (const line of readFileSync(join(root, 'Dockerfile'), 'utf8')
    .replaceAll('\\\n', ' ')
    .split('\n')) {
    if (line.startsWith('FROM ')) inStage = /\bAS javascript$/.test(line.trim())
    else if (inStage && line.startsWith('COPY ') && !line.includes('--from')) {
      const words = line.trim().split(/\s+/).slice(1)
      const target = words.at(-1) as string
      for (const source of words.slice(0, -1)) {
        // Each is copied to the same path it has here, so a source names what the stage holds.
        const kept =
          target === source ||
          (target.endsWith('/') &&
            `${target}${source.split('/').at(-1)}` === source) ||
          (target === './' && !source.includes('/'))
        expect(kept, line).toBe(true)
        sources.push(source)
      }
    }
  }
  return sources
}

test('the image build that compiles the CLI copies every file the example pack reads', () => {
  const sources = javascriptStage()
  const covered = (path: string) =>
    sources.some(
      (source) =>
        path === source ||
        path.startsWith(`${source}/`) ||
        new Bun.Glob(source).match(path),
    )
  const read = EXAMPLES.flatMap(({ name, files }) =>
    files.map(({ path }) => repoPathOf(name, path)),
  )
  expect(read.filter((path) => !covered(path))).toEqual([])
})

test("the CLI image's cache key covers every file the example pack reads", () => {
  const script = readFileSync(
    join(root, 'scripts/build-artifact-cache.py'),
    'utf8',
  )
  const block = script.match(/'host-bundle': \{\s*'paths': \[([^\]]*)\]/)?.[1]
  const keyed = [
    ...(block ?? '').replace(/#.*$/gm, '').matchAll(/'([^']+)'/g),
  ].map((m) => m[1] as string)
  expect(keyed.length).toBeGreaterThan(0)
  const read = EXAMPLES.flatMap(({ name, files }) =>
    files.map(({ path }) => repoPathOf(name, path)),
  )
  expect(
    read.filter(
      (path) => !keyed.some((at) => path === at || path.startsWith(`${at}/`)),
    ),
  ).toEqual([])
})

test('the pack refuses a symbolic link, naming it, and reads nothing through it', () => {
  const checkout = scratch()
  const outside = join(scratch(), 'secret.txt')
  writeFileSync(outside, 'not for the CLI')
  const example = join(checkout, 'examples/demo')
  mkdirSync(example, { recursive: true })
  writeFileSync(
    join(example, 'README.md'),
    '# Demo\n\nA demo.\n\n## Run it\n\n```sh\nls\n```\n',
  )
  expect(packExamples(checkout).map(({ name }) => name)).toEqual(['demo'])
  symlinkSync(outside, join(example, 'secret.txt'))
  expect(() => packExamples(checkout)).toThrow(
    'examples/demo/secret.txt is a symbolic link',
  )
  const linked = join(checkout, 'examples/linked')
  symlinkSync(join(outside, '..'), linked)
  expect(() => packExamples(checkout)).toThrow('is a symbolic link')
})

test("a packed file brings the neighbours it names, and the example's own stay put", () => {
  const checkout = scratch()
  const example = join(checkout, 'examples/demo')
  mkdirSync(join(example, 'src'), { recursive: true })
  mkdirSync(join(checkout, 'lib'), { recursive: true })
  writeFileSync(
    join(example, 'README.md'),
    '# Demo\n\nA demo.\n\n## Run it\n\n```sh\nls\n```\n',
  )
  writeFileSync(
    join(example, 'src/main.ts'),
    "import { a } from '../../../lib/a.ts'\nimport { b } from './b.ts'\n",
  )
  writeFileSync(join(example, 'src/b.ts'), 'export const b = 1\n')
  writeFileSync(join(checkout, 'lib/a.ts'), "export { c as a } from './c.ts'\n")
  writeFileSync(join(checkout, 'lib/c.ts'), 'export const c = 1\n')
  const [demo] = packExamples(checkout)
  expect(demo?.files.map(({ path }) => path)).toEqual([
    'README.md',
    'hermitbox/lib/a.ts',
    'hermitbox/lib/c.ts',
    'src/b.ts',
    'src/main.ts',
  ])
  expect(demo?.files.find(({ path }) => path === 'src/main.ts')?.text).toBe(
    "import { a } from '../hermitbox/lib/a.ts'\nimport { b } from './b.ts'\n",
  )
})
