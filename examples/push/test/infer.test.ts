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

  test('reads a Wrangler Durable Object app from wrangler.toml and wrangler.jsonc', async () => {
    const tomlPlan = await inferPushed(
      files({
        'wrangler.toml': [
          'name = "counter"',
          'main = "src/index.ts"',
          'compatibility_date = "2026-11-01"',
          '[[durable_objects.bindings]]',
          'name = "COUNTER"',
          'class_name = "Counter"',
          '[[migrations]]',
          'tag = "v1"',
          'new_sqlite_classes = ["Counter"]',
        ].join('\n'),
        'package.json': JSON.stringify({
          scripts: { dev: 'wrangler dev' },
          devDependencies: { wrangler: '4.169.0' },
        }),
        'src/index.ts':
          'export class Counter {} export default { fetch() {} }\n',
      }),
    )
    expect(tomlPlan.stack).toBe('wrangler')
    expect(tomlPlan.port).toBe(8787)
    expect(tomlPlan.start).toBe('npm run dev -- --ip 0.0.0.0 --port 8787')
    expect(tomlPlan.environment).toMatchObject({
      WRANGLER_SEND_METRICS: 'false',
      XDG_CONFIG_HOME: '/data/.hermitbox/config',
      SSL_CERT_FILE: '/data/.hermitbox/ssl/cert.pem',
    })

    const jsoncPlan = await inferPushed(
      files({
        'wrangler.jsonc':
          '{\n  // local dev port\n  "name": "do-app",\n  "dev": { "port": 9001 },\n}\n',
        'src/index.js': 'export default { fetch() {} }\n',
      }),
    )
    expect(jsoncPlan.stack).toBe('wrangler')
    expect(jsoncPlan.port).toBe(9001)
    expect(jsoncPlan.start).toBe(
      '/data/.hermitbox/wrangler/node_modules/.bin/wrangler dev --ip 0.0.0.0 --port 9001',
    )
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

describe('a Next.js app', () => {
  /** create-next-app's scripts and dependencies, with a lockfile. */
  const next = (scripts: Record<string, string>, extra = {}) =>
    files({
      'package.json': JSON.stringify({
        scripts,
        dependencies: { next: '16.0.0', react: '19.0.0' },
      }),
      'package-lock.json': '{}',
      ...extra,
    })
  const created = {
    dev: 'next dev',
    build: 'next build',
    start: 'next start',
  }

  test('is built and served as in production, without npm beside it', async () => {
    const plan = await inferPushed(next(created))
    expect(plan.stack).toBe('next')
    expect(plan.build).toBe('npm run build')
    expect(plan.serve).toBe('./node_modules/.bin/next start')
    expect(plan.start).toBe('npm run dev')
    expect(plan.environment.NEXT_TELEMETRY_DISABLED).toBe('1')
  })

  test('runs its own start script when it says more', async () => {
    const plan = await inferPushed(
      next({ ...created, start: 'next start --keepAliveTimeout 70000' }),
    )
    expect(plan.serve).toBe('npm run start')
  })

  test('keeps the dev server for a static export, a custom server or no build', async () => {
    const exported = await inferPushed(
      next(created, {
        'next.config.ts': "export default { output: 'export' }\n",
      }),
    )
    const custom = await inferPushed(
      next({ ...created, start: 'node server.js' }),
    )
    const unbuilt = await inferPushed(
      next({ dev: 'next dev', start: 'next start' }),
    )
    for (const plan of [exported, custom, unbuilt]) {
      expect(plan.build).toBeUndefined()
      expect(plan.serve).toBeUndefined()
      expect(plan.start).toBe('npm run dev')
    }
  })

  test('changes nothing for another stack', async () => {
    const plan = await inferPushed(
      files({
        'package.json': JSON.stringify({
          scripts: { dev: 'vite', build: 'vite build', start: 'vite preview' },
          dependencies: { react: '19.0.0', vite: '6.0.0' },
        }),
      }),
    )
    expect(plan.build).toBeUndefined()
    expect(plan.serve).toBeUndefined()
  })
})
