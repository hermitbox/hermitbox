// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Asking for help prints it to stdout and exits 0, before any command runs. */
import { expect, test } from 'bun:test'
import { helpFor } from '../src/help.ts'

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
    'up',
    'upgrade',
    'mcp',
    'templates',
    'node',
    'sandbox',
    'create',
    'run',
  ]) {
    const { code, out, err } = await cli(command, '--help')
    expect({ command, code, err }).toEqual({ command, code: 0, err: '' })
    expect(out).toContain(
      `hermitbox ${command === 'templates' ? 'template' : command}`,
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
