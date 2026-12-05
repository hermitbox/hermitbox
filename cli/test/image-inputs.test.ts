// SPDX-License-Identifier: AGPL-3.0-only
/** The release image compiles the CLI, control, edge and the image entrypoint from only what the
 * Dockerfile's `javascript` stage copies. Every file those builds read, text imports included,
 * must be one of those copies, so an import from outside them fails here, in the quick checks,
 * and not in the release's image build. */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const root = join(import.meta.dir, '../..')
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')
/** What the stage compiles: `release:build`'s programs (control/tools/release.ts) and the
 * image entrypoint the Dockerfile builds beside them. */
const ENTRYPOINTS = [
  'cli/src/main.ts',
  'control/src/main.ts',
  'edge/src/agent.ts',
  'deploy/image.ts',
]

/** The sources the `javascript` stage copies from the build context, as the Dockerfile names
 * them: files, directories and globs. */
function stageSources(stage: string) {
  const lines = dockerfile.replaceAll(/\\\n/g, ' ').split('\n')
  const start = lines.findIndex((line) =>
    new RegExp(`^FROM\\s.*\\sAS\\s+${stage}\\s*$`, 'i').test(line),
  )
  expect(start).toBeGreaterThanOrEqual(0)
  const sources: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^FROM\s/i.test(line)) break
    const copy = /^COPY\s+(.+)$/i.exec(line.trim())
    if (!copy || /--from=/.test(copy[1] as string)) continue
    const words = (copy[1] as string)
      .split(/\s+/)
      .filter((word) => !word.startsWith('--'))
    sources.push(...words.slice(0, -1).map((word) => word.replace(/\/$/, '')))
  }
  return sources
}
const copied = (sources: string[], path: string) =>
  sources.some(
    (source) =>
      path === source ||
      path.startsWith(`${source}/`) ||
      (/[*?[]/.test(source) && new Bun.Glob(source).match(path)),
  )

/** Every repository file a build of `entrypoints` reads, outside installed packages. */
async function inputs(entrypoints: string[]) {
  const built = await Bun.build({
    entrypoints: entrypoints.map((entry) => join(root, entry)),
    target: 'bun',
    metafile: true,
    throw: false,
  })
  expect(built.logs.filter((log) => log.level === 'error')).toEqual([])
  return Object.keys(built.metafile?.inputs ?? {})
    .map((path) => relative(root, resolve(path)))
    .filter(
      (path) =>
        !path.startsWith('..') &&
        !path.split('/').includes('node_modules') &&
        !path.includes(':'),
    )
}

test('the release stage copies every file its programs read', async () => {
  for (const entry of ENTRYPOINTS)
    expect(
      readFileSync(join(root, 'control/tools/release.ts'), 'utf8').includes(
        `'${entry}'`,
      ) || dockerfile.includes(entry),
    ).toBe(true)
  const sources = stageSources('javascript')
  const read = await inputs(ENTRYPOINTS)
  expect(read.length).toBeGreaterThan(100)
  expect(read.filter((path) => !copied(sources, path))).toEqual([])
})
