// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every test that mocks `cloudflare:workers` exports every class the repository imports from it.
 *
 * `bun run test` runs every workspace's tests in one process, and `mock.module` replaces the
 * module for all of them, so a mock that leaves out `WorkerEntrypoint` breaks another workspace's
 * Worker that extends it, in whichever test happens to run after.
 *
 * Not for: what the mocked classes do, which each test sets for itself.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')
const MOCK = "mock.module('cloudflare:workers'"

function sources() {
  const glob = new Bun.Glob('**/*.ts')
  return [...glob.scanSync({ cwd: root })]
    .filter(
      (path) =>
        !path.includes('node_modules/') &&
        !path.includes('/generated/') &&
        path !== 'cli/test/workers-mocks.test.ts',
    )
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))
}

/** The values imported from `cloudflare:workers`, leaving out `type` imports. */
export function importedNames(text: string) {
  const names: string[] = []
  const imports = text.matchAll(
    /import\s+(type\s+)?\{([^}]*)\}\s+from\s+['"]cloudflare:workers['"]/g,
  )
  for (const [, typeOnly, list] of imports) {
    if (typeOnly) continue
    for (const part of list.split(',')) {
      const name = part.trim()
      if (name && !name.startsWith('type '))
        names.push(name.split(/\s+as\s+/)[0])
    }
  }
  return names
}

/** The top-level keys of each `cloudflare:workers` mock's object, by Biome's two-space indent. */
export function mockedNames(text: string) {
  const mocks: string[][] = []
  let start = text.indexOf(MOCK)
  while (start !== -1) {
    const end = text.indexOf('\n}))', start)
    const body = text.slice(start, end === -1 ? undefined : end)
    mocks.push(
      [...body.matchAll(/^ {2}(\w+)\s*[:,]/gm)].map(([, name]) => name),
    )
    start = text.indexOf(MOCK, start + MOCK.length)
  }
  return mocks
}

test('reads imports and mocks', () => {
  expect(
    importedNames(
      "import { DurableObject, type Foo } from 'cloudflare:workers'",
    ),
  ).toEqual(['DurableObject'])
  expect(
    importedNames("import { type DurableObject } from 'cloudflare:workers'"),
  ).toEqual([])
  expect(
    mockedNames(
      `${MOCK}, () => ({\n  DurableObject: class {\n    x = 1\n  },\n  WorkerEntrypoint: Base,\n}))`,
    ),
  ).toEqual([['DurableObject', 'WorkerEntrypoint']])
})

test('every cloudflare:workers mock exports every imported class', () => {
  const files = sources()
  const imported = new Set(files.flatMap(({ text }) => importedNames(text)))
  expect(imported.size).toBeGreaterThan(0)
  const missing: string[] = []
  let mocks = 0
  for (const { path, text } of files) {
    for (const names of mockedNames(text)) {
      mocks += 1
      for (const name of imported)
        if (!names.includes(name)) missing.push(`${path}: ${name}`)
    }
  }
  expect(mocks).toBeGreaterThan(0)
  expect(missing).toEqual([])
})
