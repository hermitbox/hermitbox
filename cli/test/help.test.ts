// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Asking for help prints it to stdout and exits 0, before any command runs, and each page lists
 * what its parser takes: the verbs and flags come from the parsers' own lists. */
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { SANDBOX_AGENT_TEMPLATE } from '../../integrations/rivet/src/template.ts'
import { BUILTIN_TEMPLATES } from '../src/builtin-template.ts'
import { CONFIG_VERBS } from '../src/client-config.ts'
import { CONNECT_FLAGS, CREATE_FLAGS } from '../src/create-agent.ts'
import { DB_FLAGS, DB_INTERNAL_VERBS, DB_VERBS } from '../src/db-verbs.ts'
import { DEPLOY_FLAGS, DEPLOY_VERBS } from '../src/deploy-cloudflare.ts'
import { DOCTOR_FLAGS } from '../src/doctor.ts'
import { helpFor, helpPage } from '../src/help.ts'
import { KEY_FLAGS, KEY_VERBS } from '../src/key.ts'
import { MCP_FLAGS } from '../src/mcp.ts'
import { JOIN_FLAGS, NODE_FLAGS, NODE_VERBS } from '../src/node.ts'
import { PROJECT_FLAGS, PROJECT_VERBS } from '../src/project.ts'
import {
  RUN_FLAGS,
  SANDBOX_FLAGS,
  SANDBOX_INTERNAL_VERBS,
  SANDBOX_VERBS,
} from '../src/sandbox.ts'
import { FIELD_FLAGS, FIELD_VERBS, GIT_VERBS } from '../src/sandbox-field.ts'
import { PYTHON_FLAGS } from '../src/sandbox-kernel.ts'
import { TEMPLATE_FLAGS, TEMPLATE_VERBS } from '../src/template.ts'
import {
  DOWN_FLAGS,
  PRESETS,
  UP_FLAGS,
  UP_INTERNAL_FLAGS,
  UPGRADE_FLAGS,
} from '../src/up-preset.ts'
import { WEBHOOK_FLAGS, WEBHOOK_VERBS } from '../src/webhook.ts'

const main = new URL('../src/main.ts', import.meta.url).pathname

async function cli(...args: string[]) {
  // No credentials and no home to act on: a command that ran instead of its help would fail.
  const child = Bun.spawn([process.execPath, main, ...args], {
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

test('the root help lists every command, on stdout with exit 0', async () => {
  for (const args of [[], ['--help'], ['-h'], ['help']]) {
    const { code, out, err } = await cli(...args)
    expect({ code, err }).toEqual({ code: 0, err: '' })
    for (const command of [
      'run',
      'sandbox',
      'mcp',
      'up',
      'down',
      'deploy',
      'upgrade',
      'doctor',
      'config',
      '--version',
    ])
      expect(out).toContain(`  ${command}`)
  }
})

test('a command asked for help prints its page instead of running', async () => {
  for (const command of [
    'down',
    'deploy',
    'up',
    'upgrade',
    'mcp',
    'templates',
    'examples',
    'node',
    'sandbox',
    'create',
    'run',
  ]) {
    const { code, out, err } = await cli(command, '--help')
    expect({ command, code, err }).toEqual({ command, code: 0, err: '' })
    expect(out).toContain(
      `hermitbox ${command === 'templates' ? 'template' : command === 'examples' ? 'example' : command}`,
    )
    expect(out).toContain('Docs: https://docs.hermitbox.dev')
  }
  expect((await cli('help', 'down')).out).toBe((await cli('down', '-h')).out)
})

test('help after -- belongs to the command being run', () => {
  expect(helpFor(['run', '--', 'grep', '--help'])).toBeUndefined()
  expect(helpFor(['sandbox', 'exec', 'sb_1', '--', 'ls', '-h'])).toBeUndefined()
  expect(helpFor(['run', '--help', '--', 'ls'])).toContain(
    'hermitbox run [options] -- <command...>',
  )
  expect(helpFor(['sandbox', 'ls'])).toBeUndefined()
})

test('an unknown command says so on stderr and exits 1', async () => {
  const { code, out, err } = await cli('frobnicate')
  expect({ code, out }).toEqual({ code: 1, out: '' })
  expect(err).toContain("Unknown command: frobnicate. Run 'hermitbox --help'")
})

const each = (table: Record<string, readonly string[]>) =>
  Object.values(table).flat()

/** Every verb and flag each command's parser takes, from the parser's own lists. */
const accepted: Record<string, readonly string[]> = {
  run: RUN_FLAGS,
  sandbox: [
    ...SANDBOX_VERBS,
    ...each(SANDBOX_FLAGS),
    ...FIELD_VERBS,
    ...each(FIELD_FLAGS),
    ...GIT_VERBS,
    ...PYTHON_FLAGS,
  ],
  create: CREATE_FLAGS,
  connect: CONNECT_FLAGS,
  fork: [],
  template: [
    ...TEMPLATE_VERBS,
    ...each(TEMPLATE_FLAGS),
    ...BUILTIN_TEMPLATES,
    SANDBOX_AGENT_TEMPLATE,
  ],
  example: [],
  mcp: MCP_FLAGS,
  webhook: [...WEBHOOK_VERBS, ...WEBHOOK_FLAGS],
  up: [...UP_FLAGS, ...PRESETS],
  down: DOWN_FLAGS,
  deploy: [...DEPLOY_VERBS, ...DEPLOY_FLAGS],
  upgrade: UPGRADE_FLAGS,
  doctor: DOCTOR_FLAGS,
  node: [...NODE_VERBS, ...NODE_FLAGS, ...JOIN_FLAGS],
  key: [...KEY_VERBS, ...KEY_FLAGS],
  project: [...PROJECT_VERBS, ...PROJECT_FLAGS],
  db: [...DB_VERBS, ...DB_FLAGS],
  config: CONFIG_VERBS,
}
/** What the installer and OpenSSH call, which no person types. */
const internal: Record<string, readonly string[]> = {
  db: DB_INTERNAL_VERBS,
  sandbox: SANDBOX_INTERNAL_VERBS,
  up: UP_INTERNAL_FLAGS,
}
const word = (token: string) =>
  new RegExp(
    `(?<![\\w-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`,
  )

test('each page names every verb and flag its parser takes', () => {
  const missing = Object.entries(accepted).flatMap(([command, tokens]) => {
    const page = helpPage(command)
    expect(page, command).not.toBe(helpFor(['--help']))
    return tokens
      .filter((token) => !word(token).test(page))
      .map((token) => `${command} ${token}`)
  })
  expect(missing).toEqual([])
})

test('every command on the root page has its own page', () => {
  const root = helpFor([]) as string
  for (const command of Object.keys(accepted))
    expect(root).toContain(`  ${command}  `)
})

test('internal commands and flags stay out of help', () => {
  expect(helpFor([])).not.toContain('bootstrap-install')
  for (const [command, tokens] of Object.entries(internal))
    for (const token of tokens)
      expect(word(token).test(helpPage(command)), token).toBe(false)
})

test('config alone prints its page; another verb is a usage error', async () => {
  const page = await cli('config')
  expect({ code: page.code, err: page.err }).toEqual({ code: 0, err: '' })
  expect(page.out).toContain('hermitbox config key')
  const wrong = await cli('config', 'frobnicate')
  expect({ code: wrong.code, out: wrong.out }).toEqual({ code: 1, out: '' })
  expect(wrong.err).toStartWith('Usage: hermitbox config key')
})

test('usage errors say Usage: and write placeholders in kebab-case', () => {
  const source = new URL('../src/', import.meta.url).pathname
  const lines = readdirSync(source)
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) =>
      readFileSync(source + file, 'utf8')
        .split('\n')
        .map((line, index) => ({ at: `${file}:${index + 1}`, line })),
    )
  const lower = lines.filter(({ line }) => /['"`]usage:/.test(line))
  // A usage line ends at its string's end or at an escaped newline.
  const shouting = lines.filter(({ line }) =>
    /Usage: hermitbox[^'"`\\]*\b[A-Z][A-Z_]{2,}\b/.test(line),
  )
  expect([...lower, ...shouting].map(({ at }) => at)).toEqual([])
})
