// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Tests that a pushed commit's files are read into a plan the way the CLI's
 * `hermitbox template from` reads a checkout, through the few calls of Bun's
 * file API it uses. Not for building the preview (`preview.ts`).
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inferPushed, reader } from '../src/infer.ts'

const files = (entries: Record<string, string>) =>
  new Map(
    Object.entries(entries).map(([path, body]) => [
      path,
      new TextEncoder().encode(body),
    ]),
  )

describe('inferPushed', () => {
  test('reads a Node app the way the CLI does', async () => {
    const plan = await inferPushed(
      files({
        'package.json': JSON.stringify({
          scripts: { dev: 'vite' },
          dependencies: { react: '19.0.0', vite: '6.0.0' },
        }),
        'index.html': '<div id=root></div>',
      }),
    )
    expect(plan.stack).toBe('react')
    expect(plan.port).toBe(5173)
  })

  test('reads a Python app', async () => {
    const plan = await inferPushed(
      files({
        'requirements.txt': 'fastapi\nuvicorn\n',
        'main.py': 'app = None\n',
      }),
    )
    expect(plan.stack).toBe('fastapi')
  })

  test('says why when it cannot tell', async () => {
    await expect(inferPushed(files({ 'notes.md': '# hi\n' }))).rejects.toThrow()
  })
})

describe("the Worker's reader", () => {
  const root = mkdtempSync(join(tmpdir(), 'push-reader-'))
  mkdirSync(join(root, 'src/app'), { recursive: true })
  writeFileSync(join(root, 'src/app/main.py'), 'x = 1\n')
  writeFileSync(join(root, 'pyproject.toml'), '[project]\nname = "a"\n')
  writeFileSync(join(root, 'tsconfig.json'), '{ // a comment\n "a": 1, }\n')
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('reads files as Bun does', async () => {
    const file = reader.file(join(root, 'pyproject.toml'))
    expect(await file.exists()).toBe(true)
    expect(file.size).toBe(Bun.file(join(root, 'pyproject.toml')).size)
    expect(await reader.file(join(root, 'missing')).exists()).toBe(false)
    expect(await reader.file(join(root, 'src')).exists()).toBe(false)
  })

  test('parses JSONC and TOML as Bun does', async () => {
    const jsonc = await reader.file(join(root, 'tsconfig.json')).text()
    expect(reader.JSONC.parse(jsonc)).toEqual(Bun.JSONC.parse(jsonc))
    const toml = await reader.file(join(root, 'pyproject.toml')).text()
    expect(reader.TOML.parse(toml) as object).toEqual(Bun.TOML.parse(toml))
  })

  test('globs as Bun does', async () => {
    for (const pattern of ['**/*.py', '*.toml', 'src/**']) {
      const ours = []
      for await (const path of new reader.Glob(pattern).scan(root))
        ours.push(path)
      const buns = []
      for await (const path of new Bun.Glob(pattern).scan(root)) buns.push(path)
      expect(ours.sort()).toEqual(buns.sort())
    }
  })
})
