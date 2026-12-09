// SPDX-License-Identifier: Apache-2.0
/**
 * The packed SDK typechecks in a strict TypeScript project that installs it: the release's own
 * build and pack, then `tsc` over consumers with `erasableSyntaxOnly` and no DOM library. One
 * imports every entry point that needs no AI framework, with `skipLibCheck` off, so the
 * declarations it reaches are checked under the consumer's options; the other imports every entry
 * point with the optional peers installed. Not for the SDK's behaviour, which the other tests
 * here cover.
 */
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const sdk = new URL('..', import.meta.url).pathname
const repo = join(sdk, '../..')
const manifest = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'))

function run(command: string[], cwd: string) {
  const result = Bun.spawnSync(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  return {
    code: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  }
}

// What an install puts beside the package: its dependencies, and Node's types.
function installed(name: string) {
  for (const base of [join(sdk, 'node_modules'), join(repo, 'node_modules')]) {
    const path = join(base, name)
    if (existsSync(path)) return realpathSync(path)
  }
  throw new Error(`${name} is not installed`)
}

function link(modules: string, name: string) {
  const target = join(modules, name)
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(installed(name), target)
}

const consumer = `import { Hermitbox, HermitboxError, type Sandbox } from 'hermitbox'
import * as backend from 'hermitbox/backend'
import * as codingAgents from 'hermitbox/coding-agents'
import * as provider from 'hermitbox/provider'

export async function first(box: Hermitbox): Promise<Sandbox | undefined> {
  try {
    return (await box.sandboxes())[0]
  } catch (error) {
    if (error instanceof HermitboxError) return undefined
    throw error
  }
}
export const surface = { backend, codingAgents, provider }
`

// Every entry point, as a project that installed each optional peer would import them.
const everything = `${Object.keys(manifest.exports)
  .map(
    (entry, index) =>
      `import * as entry${index} from 'hermitbox${entry.slice(1)}'\n`,
  )
  .join('')}export const surface = [${Object.keys(manifest.exports)
  .map((_, index) => `entry${index}`)
  .join(', ')}]
`

const strict = {
  target: 'ES2023',
  lib: ['ES2023'],
  types: ['node'],
  strict: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  noEmit: true,
  skipLibCheck: false,
}

// The AI frameworks' own declarations need the DOM library or looser options, so the consumer
// of every entry point skips checking declarations; it still resolves and reads every one the
// SDK ships, and an error in a source file is never skipped.
const consumers = [
  { name: 'core', source: consumer, options: strict },
  {
    name: 'everything',
    source: everything,
    options: { ...strict, skipLibCheck: true },
  },
]

test(
  'a strict project typechecks against the packed SDK',
  () => {
    const work = mkdtempSync(join(tmpdir(), 'hermitbox-sdk-types-'))
    try {
      const built = run(['bun', 'run', 'build'], sdk)
      if (built.code !== 0) throw new Error(built.output)
      const packed = run(['bun', 'pm', 'pack', '--destination', work], sdk)
      if (packed.code !== 0) throw new Error(packed.output)
      const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'))
      if (!tarball) throw new Error(packed.output)

      const project = join(work, 'project')
      const modules = join(project, 'node_modules')
      const unpacked = join(modules, 'hermitbox')
      mkdirSync(unpacked, { recursive: true })
      const extract = run(
        [
          'tar',
          '-xzf',
          join(work, tarball),
          '-C',
          unpacked,
          '--strip-components=1',
        ],
        work,
      )
      expect(extract.code).toBe(0)
      for (const name of Object.keys(manifest.dependencies)) link(modules, name)
      for (const name of Object.keys(manifest.peerDependencies))
        link(modules, name)
      link(modules, '@types/node')

      // Every entry point's types are declarations the package ships.
      for (const entry of Object.values(manifest.exports) as {
        types: string
      }[]) {
        expect(entry.types).toEndWith('.d.ts')
        expect(existsSync(join(unpacked, entry.types))).toBe(true)
      }

      writeFileSync(join(project, 'package.json'), '{ "type": "module" }\n')
      const tsc = join(repo, 'node_modules/typescript/bin/tsc')
      for (const { name, source, options } of consumers) {
        writeFileSync(join(project, `${name}.ts`), source)
        for (const resolution of [
          { module: 'NodeNext', moduleResolution: 'NodeNext' },
          { module: 'ESNext', moduleResolution: 'Bundler' },
        ]) {
          const config = join(
            project,
            `tsconfig.${name}.${resolution.moduleResolution}.json`,
          )
          writeFileSync(
            config,
            JSON.stringify({
              compilerOptions: { ...options, ...resolution },
              files: [`${name}.ts`],
            }),
          )
          const checked = run(
            ['bun', tsc, '-p', config, '--listFiles'],
            project,
          )
          expect(checked.output).not.toContain('error TS')
          expect(checked.code).toBe(0)
          // The consumer read the shipped declarations, never the sources.
          expect(checked.output).toContain(
            'node_modules/hermitbox/dist/index.d.ts',
          )
          expect(checked.output).not.toContain('node_modules/hermitbox/src/')
        }
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  },
  { timeout: 180_000 },
)
