// SPDX-License-Identifier: AGPL-3.0-only
/** The server preset's agentOS: installed whole from the signed archive, left alone when it is
 * the same, refused when the archive holds a link, and skipped where the release has none. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTOS_ASSET } from '../../control/src/server-release.ts'
import { installAgentos } from '../src/up-agentos.ts'

let dir: string
let assets: string
let target: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hermitbox-agentos-'))
  assets = join(dir, 'assets')
  target = join(dir, 'lib/agentos')
  mkdirSync(assets)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Pack `files` as release.yml packs the distribution: the directory's contents under `.`. */
function pack(files: Record<string, string>, link?: string) {
  const tree = mkdtempSync(join(dir, 'tree-'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(tree, name, '..'), { recursive: true })
    writeFileSync(join(tree, name), text)
  }
  if (link) symlinkSync('/etc/passwd', join(tree, link))
  const packed = Bun.spawnSync([
    'tar',
    '-C',
    tree,
    '-czf',
    join(assets, AGENTOS_ASSET),
    '.',
  ])
  expect(packed.exitCode).toBe(0)
}

test('the distribution is installed whole, and again only when it changes', async () => {
  pack({ 'distribution.json': '{}', 'agentos-core/dist/a.js': 'one' })
  expect(await installAgentos(assets, target)).toBe(true)
  expect(readFileSync(join(target, 'agentos-core/dist/a.js'), 'utf8')).toBe(
    'one',
  )
  expect(await installAgentos(assets, target)).toBe(false)
  pack({ 'distribution.json': '{}', 'agentos-core/dist/b.js': 'two' })
  expect(await installAgentos(assets, target)).toBe(true)
  // The new distribution replaced the old one; nothing of the old one stays.
  expect(existsSync(join(target, 'agentos-core/dist/a.js'))).toBe(false)
  expect(readFileSync(join(target, 'agentos-core/dist/b.js'), 'utf8')).toBe(
    'two',
  )
  expect(existsSync(`${target}.next`)).toBe(false)
  expect(existsSync(`${target}.old`)).toBe(false)
})

test('an archive with a link is refused and the installed distribution stays', async () => {
  pack({ 'distribution.json': '{}' })
  await installAgentos(assets, target)
  pack({ 'distribution.json': '{"changed":true}' }, 'escape')
  await expect(installAgentos(assets, target)).rejects.toThrow(
    'links and special modes are refused',
  )
  expect(readFileSync(join(target, 'distribution.json'), 'utf8')).toBe('{}')
  expect(existsSync(`${target}.next`)).toBe(false)
})

test('a release without agentOS for this machine installs nothing', async () => {
  expect(await installAgentos(assets, target)).toBe(false)
  expect(existsSync(target)).toBe(false)
})
