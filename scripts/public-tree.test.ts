// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The public tree carries the product, not its working records. Plans, briefs, progress diaries,
 * milestone names and comparisons with other sandbox products live in the maintainers' own
 * records; a change that brings one back fails here.
 *
 * Not for: licence inventories (docs/licences/) or third-party notices, which are the product's.
 */
import { expect, test } from 'bun:test'
import { dirname, join, relative, resolve } from 'node:path'

const root = join(import.meta.dir, '..')
const tracked = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: root })
  .stdout.toString()
  .split('\0')
  .filter(Boolean)
const prose = tracked.filter(
  (path) =>
    /\.(md|ya?ml)$/.test(path) &&
    !path.includes('/notices/') &&
    !path.startsWith('LICENSES/') &&
    path !== 'scripts/public-tree.test.ts',
)
const read = (path: string) => Bun.file(join(root, path)).text()

test('no plan, brief or progress diary is tracked', () => {
  const records = tracked.filter(
    (path) => /^PLAN[-\w]*\.md$/.test(path) || path.startsWith('docs/checks/') || /progress\.md$/.test(path),
  )
  expect(records).toEqual([])
})

test('prose names no milestone, internal run or other sandbox product', async () => {
  const internal = /\bK[0-9]{1,2}\b|github\.com\/cubepals\/pryx|\b(E2B|Daytona|Runloop|CodeSandbox|Vercel Sandbox)\b/
  const found: string[] = []
  for (const path of prose) {
    const lines = (await read(path)).split('\n')
    lines.forEach((line, i) => {
      if (internal.test(line)) found.push(`${path}:${i + 1}: ${line.trim().slice(0, 120)}`)
    })
  }
  expect(found).toEqual([])
})

test('no installed package or link out of the checkout is tracked', () => {
  const links = Bun.spawnSync(['git', 'ls-files', '-s', '-z'], { cwd: root })
    .stdout.toString()
    .split('\0')
    .filter((entry) => entry.startsWith('120000 '))
    .map((entry) => {
      const [meta = '', path = ''] = entry.split('\t')
      const blob = meta.split(' ')[1] ?? ''
      const target = Bun.spawnSync(['git', 'cat-file', 'blob', blob], {
        cwd: root,
      }).stdout.toString()
      return { path, target }
    })
  const outside = links
    .filter(({ path, target }) =>
      relative(root, resolve(root, dirname(path), target)).startsWith('..'),
    )
    .map(({ path, target }) => `${path} -> ${target}`)
  expect(outside).toEqual([])
  expect(tracked.filter((path) => /(^|\/)node_modules(\/|$)/.test(path))).toEqual([])
})
