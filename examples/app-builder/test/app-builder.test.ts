// SPDX-License-Identifier: Apache-2.0
/** The app builder's parts that need no Hermitbox: choosing the agent and its keys, reading
 * agents' output, and the scripted agent editing a starter project as it would in a sandbox.
 * control/e2e/app-builder.e2e.test.ts runs the whole builder against a real deployment. */
import { expect, test } from 'bun:test'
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
import type { Hermitbox, Sandbox } from 'hermitbox'
import { agentTurn, chooseAgent, readStep } from '../agents.ts'
import { exportGit, remoteRefusal } from '../inspect.ts'
import { Builder, type Project } from '../project.ts'
import { Store } from '../store.ts'

test('the agent is the one named, else the first whose key is set, else the scripted one', () => {
  expect(chooseAgent({}).agent).toBe('scripted')
  expect(chooseAgent({ OPENAI_API_KEY: 'k' })).toEqual({
    agent: 'codex',
    keys: { OPENAI_API_KEY: 'k' },
  })
  expect(chooseAgent({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' })).toEqual({
    agent: 'claude',
    keys: { ANTHROPIC_API_KEY: 'a' },
  })
  expect(() => chooseAgent({ APP_BUILDER_AGENT: 'claude' })).toThrow(
    'ANTHROPIC_API_KEY',
  )
  expect(() => chooseAgent({ APP_BUILDER_AGENT: 'other' })).toThrow('one of')
})

test("a key reaches the agent's run and nothing else", () => {
  const turn = agentTurn('claude', 'Make a clock', { ANTHROPIC_API_KEY: 'k' })
  expect(turn.command.at(-1)).toBe('Make a clock')
  expect(turn.command.join(' ')).not.toContain('k ')
  expect(turn.env.ANTHROPIC_API_KEY).toBe('k')
  expect(agentTurn('scripted', 'x', {}).env).toEqual({})
})

test("Claude Code's and Codex's lines become steps; other lines are shown as they are", () => {
  expect(
    readStep(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Reading' },
            {
              type: 'tool_use',
              name: 'Edit',
              input: { file_path: 'src/App.jsx' },
            },
          ],
        },
      }),
    ),
  ).toEqual([
    { kind: 'text', text: 'Reading' },
    { kind: 'tool', name: 'Edit', detail: 'src/App.jsx' },
  ])
  expect(
    readStep(JSON.stringify({ type: 'result', result: 'ok', is_error: false })),
  ).toEqual([{ kind: 'done', text: 'ok', failed: false }])
  expect(
    readStep(
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'npm test' },
      }),
    ),
  ).toEqual([{ kind: 'tool', name: 'Bash', detail: 'npm test' }])
  expect(readStep('plain words')).toEqual([
    { kind: 'text', text: 'plain words' },
  ])
  expect(readStep('{"type":"system"}')).toEqual([])
})

test('the scripted agent builds the page and its database API, and keeps what it was asked', () => {
  const project = mkdtempSync(join(tmpdir(), 'app-builder-project-'))
  try {
    mkdirSync(join(project, 'src'))
    writeFileSync(join(project, 'src/App.jsx'), 'export default () => null\n')
    const agent = new URL('../sandbox/scripted-agent.mjs', import.meta.url)
      .pathname
    const run = (prompt: string) => {
      const done = Bun.spawnSync(['node', agent, prompt], { cwd: project })
      expect(done.exitCode).toBe(0)
      return done.stdout.toString().trim().split('\n').flatMap(readStep)
    }
    const first = run('Make a grocery list called Groceries in green')
    expect(first.at(-1)).toEqual({
      kind: 'done',
      text: 'Built "Groceries".',
      failed: false,
    })
    const page = readFileSync(join(project, 'src/App.jsx'), 'utf8')
    expect(page).toContain('{"Groceries"}')
    expect(page).toContain('#15803d')
    expect(readFileSync(join(project, 'vite.config.mjs'), 'utf8')).toContain(
      'itemsApi()',
    )
    // The preview is served under a path that Vite's base keeps without its closing slash; the
    // page's API address must still land under it.
    const line = page.split('\n').find((each) => each.startsWith('const api'))
    for (const base of ['/sandboxes/s/ports/5173', '/sandboxes/s/ports/5173/'])
      expect(
        new Function(
          'meta',
          `${line?.replaceAll('import.meta', 'meta')}; return api`,
        )({
          env: { BASE_URL: base },
        }),
      ).toBe('/sandboxes/s/ports/5173/api/items')
    expect(readFileSync(join(project, 'vite.config.mjs'), 'utf8')).toContain(
      "base: `${process.env.HERMITBOX_PREVIEW_PATH || ''}/`",
    )
    run('Now make it purple')
    const second = readFileSync(join(project, 'src/App.jsx'), 'utf8')
    expect(second).toContain('{"Groceries"}')
    expect(second).toContain('#7e22ce')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('records survive a restart of the builder', () => {
  const directory = mkdtempSync(join(tmpdir(), 'app-builder-state-'))
  try {
    const path = join(directory, 'nested/projects.json')
    new Store<{ n: number }>(path).put('a', { n: 1 })
    expect(new Store<{ n: number }>(path).get('a')).toEqual({ n: 1 })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** A sandbox stand-in whose commands and files are a local directory's. */
function localBox(root: string) {
  return {
    files: {
      mkdir: async (path: string) =>
        mkdirSync(join(root, path), { recursive: true }),
      delete: async (path: string) => rmSync(join(root, path)),
    },
    run: async (command: string[]) => {
      const done = Bun.spawnSync(command, { cwd: root })
      return {
        code: done.exitCode,
        stdout: done.stdout.toString(),
        stderr: done.stderr.toString(),
      }
    },
    readBytes: async (path: string) => readFileSync(join(root, path)),
  } as unknown as Sandbox
}
const project = {
  name: 'Groceries',
  versions: [{ n: 1, prompt: 'Make a list' }],
} as Project

test("the export leaves the sandbox's git, packages and hooks behind, and refuses links", async () => {
  const root = mkdtempSync(join(tmpdir(), 'app-builder-export-'))
  try {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/App.jsx'), 'export default 1\n')
    mkdirSync(join(root, 'node_modules/x'), { recursive: true })
    writeFileSync(join(root, 'node_modules/x/index.js'), '')
    mkdirSync(join(root, '.git/hooks'), { recursive: true })
    const marker = join(root, 'hook-ran')
    writeFileSync(
      join(root, '.git/hooks/pre-commit'),
      `#!/bin/sh\ntouch ${marker}\n`,
      {
        mode: 0o755,
      },
    )
    const done = await exportGit(localBox(root), project)
    const clone = join(root, 'clone')
    expect(
      Bun.spawnSync(['git', 'clone', '-q', done.bundle, clone]).exitCode,
    ).toBe(0)
    const files = Bun.spawnSync([
      'git',
      '-C',
      clone,
      'ls-files',
    ]).stdout.toString()
    expect(files.trim().split('\n')).toEqual(['src/App.jsx'])
    expect(existsSync(marker)).toBe(false)
    rmSync(clone, { recursive: true })
    symlinkSync('/etc/passwd', join(root, 'src/link'))
    await expect(exportGit(localBox(root), project)).rejects.toThrow('links')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an export pushes only to a network remote', () => {
  for (const remote of [
    'https://example.com/owner/app.git',
    'ssh://git@example.com/owner/app.git',
    'git@example.com:owner/app.git',
  ])
    expect(remoteRefusal(remote), remote).toBeUndefined()
  for (const remote of [
    'main',
    './main',
    '/srv/repo',
    'file:///srv/repo',
    'ext::sh -c id',
    '--upload-pack=id',
    'http://example.com/app.git',
    'git@example.com:-oProxyCommand=id',
  ])
    expect(remoteRefusal(remote), remote).toBeString()
})

test("a page whose stream has closed doesn't fail a restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-listen-'))
  try {
    const fork = { id: 'fork', previewUrl: 'https://preview' }
    const snapshot = { id: 'snap', fork: async () => fork }
    const box = { state: 'stopped', snapshots: async () => [snapshot] }
    const hb = { sandbox: async () => box } as unknown as Hermitbox
    const builder = new Builder(hb, 'scripted', {}, join(dir, 'projects.json'))
    builder.store.put('p', {
      id: 'p',
      owner: 'me',
      name: 'App',
      sandbox: 'first',
      previewUrl: 'https://old',
      versions: [
        { n: 1, snapshot: 'snap', sandbox: 'first', prompt: 'x', at: '' },
      ],
      agentIn: [],
      required: [],
    } as Project)
    const seen: string[] = []
    builder.listen('p', () => {
      throw new TypeError('Invalid state: Controller is already closed')
    })
    builder.listen('p', (event) => seen.push(event.type))
    expect((await builder.restore('p', 1)).sandbox).toBe('fork')
    expect(seen).toEqual(['project'])
    expect((await builder.restore('p', 1)).sandbox).toBe('fork')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
