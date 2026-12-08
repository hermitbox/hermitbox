// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Asking for help prints it to stdout and exits 0, before any command runs, and each page lists
 * what its parser takes: the verbs and flags come from the parsers' own lists. */
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { accepted as acceptedFor } from '../src/command-flags.ts'
import { DB_INTERNAL_VERBS } from '../src/db-verbs.ts'
import { helpFor, helpPage } from '../src/help.ts'
import { SANDBOX_INTERNAL_VERBS } from '../src/sandbox.ts'
import { UP_INTERNAL_FLAGS } from '../src/up-preset.ts'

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

/** What the installer and OpenSSH call, which no person types. */
const internal: Record<string, readonly string[]> = {
  db: DB_INTERNAL_VERBS,
  sandbox: SANDBOX_INTERNAL_VERBS,
  up: UP_INTERNAL_FLAGS,
}
/** Every verb and flag each command's parser takes that a person types, from the list `main.ts`
 * refuses any other flag with. */
const accepted: Record<string, readonly string[]> = Object.fromEntries(
  await Promise.all(
    [
      'run',
      'sandbox',
      'create',
      'connect',
      'fork',
      'template',
      'example',
      'mcp',
      'webhook',
      'up',
      'down',
      'deploy',
      'upgrade',
      'doctor',
      'node',
      'key',
      'project',
      'db',
      'config',
    ].map(async (command) => [
      command,
      ((await acceptedFor(command)) ?? []).filter(
        (token) =>
          !internal[command]?.includes(token) &&
          // `connect` names `--env` only to send it to `create`.
          !(command === 'connect' && token === '--env'),
      ),
    ]),
  ),
)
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

test('a flag its command does not read is refused before the command runs', async () => {
  // Without credentials, a command that ran would fail for them instead.
  const refused = await cli('sandbox', 'create', '--memory', '2048')
  expect({ code: refused.code, out: refused.out }).toEqual({ code: 1, out: '' })
  expect(refused.err).toStartWith(
    "Unknown option for hermitbox sandbox: --memory. Run 'hermitbox sandbox --help' for its options.",
  )
  for (const args of [
    ['up', '--preset', 'user', '--frobnicate'],
    ['down', '--purge-all'],
    ['run', '--memory', '1', '--', 'ls'],
    ['sandbox', 'grep', 'sb_1', 'pattern', '--memory'],
    ['sandbox', 'git', 'sb_1', 'push', '--dry-run'],
    ['sandbox', 'git', 'sb_1', 'status', '--short'],
  ]) {
    const { code, err } = await cli(...args)
    expect(code, args.join(' ')).toBe(1)
    expect(err, args.join(' ')).toStartWith('Unknown option for hermitbox')
  }
})

test("a command's own arguments are never taken for its flags", async () => {
  for (const args of [
    ['run', '--units', '1', '--', 'ls', '--all'],
    ['sandbox', 'exec', 'sb_1', 'ls', '--all'],
    ['sandbox', 'exec', 'sb_1', '--timeout', '5', '--', 'ls', '--all'],
    ['sandbox', 'spawn', 'sb_1', 'sleep', '--help-me'],
    ['sandbox', 'ssh', 'sb_1', 'ls', '--all'],
    ['sandbox', 'grep', 'sb_1', '--memory'],
    ['sandbox', 'replace', 'sb_1', '--old', '--new', '--paths', 'a'],
    ['sandbox', 'wait-log', 'sb_1', 'proc_1', '--ready'],
    ['sandbox', 'cp', '--a', 'sb_1:/b'],
    ['sandbox', 'git', 'sb_1', 'commit', '--fix: a message'],
    ['sandbox', 'git', 'sb_1', 'add', '--weird-name', 'b'],
  ]) {
    const { code, err } = await cli(...args)
    expect(code, args.join(' ')).toBe(1)
    expect(err, args.join(' ')).not.toContain('Unknown option')
  }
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
