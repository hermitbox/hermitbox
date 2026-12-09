// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every showcase under `docs/showcases/` runs on a Hermitbox host: each page names the example
 * `hermitbox example` writes for it, and that example's code calls Hermitbox, through the SDK
 * (a value imported from `hermitbox`) or its public API (a `/v1/` path).
 *
 * Not for: what an example does once it has a sandbox, which its own tests check.
 */
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')
const pages = join(root, 'docs/showcases')

/** Examples a showcase names while they are rebuilt on a Hermitbox host in a change of their own. */
const REBUILDING = new Set(['browser', 'browser-worker'])

/** The examples a page names: `hermitbox example <name>` or a link into `examples/<name>`. */
export function namedExamples(text: string) {
  const names = new Set<string>()
  for (const [, name] of text.matchAll(/hermitbox example ([a-z][\w-]*)/g))
    names.add(name as string)
  for (const [, name] of text.matchAll(/\bexamples\/([a-z][\w-]*)/g))
    names.add(name as string)
  return names
}

/** A value imported from the SDK, or a request to the public API, in one source file. */
export function callsHermitbox(source: string) {
  return (
    /^\s*import\s+(?!type\b)[^;]*?\bfrom\s+['"]hermitbox(?:\/[\w-]+)?['"]/m.test(
      source,
    ) || /['"`}]\/v1\/[a-z]/.test(source)
  )
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'test', '.wrangler'].includes(entry.name)) return []
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sources(path)
    return /\.(ts|tsx|js|mjs)$/.test(entry.name) ? [path] : []
  })
}

const showcases = readdirSync(pages).filter(
  (name) => name.endsWith('.md') && name !== 'index.md',
)

test('each showcase names an example that exists', () => {
  const missing: string[] = []
  for (const page of showcases) {
    const names = [
      ...namedExamples(readFileSync(join(pages, page), 'utf8')),
    ].filter((name) => existsSync(join(root, 'examples', name)))
    if (names.length === 0) missing.push(page)
  }
  expect(missing).toEqual([])
})

test("each showcase's example calls Hermitbox", () => {
  const without: string[] = []
  for (const page of showcases)
    for (const name of namedExamples(readFileSync(join(pages, page), 'utf8'))) {
      const dir = join(root, 'examples', name)
      if (!existsSync(dir) || REBUILDING.has(name)) continue
      if (
        !sources(dir).some((file) => callsHermitbox(readFileSync(file, 'utf8')))
      )
        without.push(`${page}: examples/${name}`)
    }
  expect(without).toEqual([])
})

test('a type alone is not a call, an import of a value or an API path is', () => {
  expect(callsHermitbox("import type { Sandbox } from 'hermitbox'")).toBe(false)
  expect(
    callsHermitbox(
      "import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'",
    ),
  ).toBe(false)
  expect(callsHermitbox("import { Hermitbox } from 'hermitbox'")).toBe(true)
  expect(
    callsHermitbox("import { agent } from 'hermitbox/coding-agents'"),
  ).toBe(true)
  expect(callsHermitbox('fetch(`${api}/v1/sandboxes`)')).toBe(true)
  expect(callsHermitbox('// see the /v1/sandboxes route')).toBe(false)
  expect(callsHermitbox("const path = '/v1/sandboxes'")).toBe(true)
})
