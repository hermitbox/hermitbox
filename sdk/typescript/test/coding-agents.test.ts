// SPDX-License-Identifier: Apache-2.0
/** Installing a coding agent into an existing sandbox and giving it one headless task. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentLauncher,
  codingAgentTask,
  installCodingAgent,
} from '../src/coding-agents.ts'
import type { Sandbox } from '../src/index.ts'

function standIn(isolation: string, runtime = 'present') {
  const ran: string[] = []
  const box = {
    isolation,
    files: { mkdir: async () => undefined },
    write: async () => undefined,
    execLimitSeconds: async () => undefined,
    run: async (command: string | string[]) => {
      if (Array.isArray(command))
        return { code: 0, stdout: `${runtime}\n`, stderr: '' }
      ran.push(command)
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  return { box: box as unknown as Sandbox, ran }
}

test('a listed agent installs on the sandbox it is given, on its tier', async () => {
  const { box, ran } = standIn('container')
  const installed = await installCodingAgent(box, 'claude')
  expect(installed).toEqual({ launcher: agentLauncher, bin: 'claude' })
  expect(ran[0]).toContain('npm install -g --prefix')
  expect(ran[0]).toContain('@anthropic-ai/claude-code@')
  expect(ran.at(-1)).toContain(`test -x '${agentLauncher}'`)
})

test('the process tier bootstraps its own runtime, and wasm is refused by name', async () => {
  const process = standIn('process')
  await installCodingAgent(process.box, 'codex')
  expect(process.ran[0]).toContain('uname -m')
  await expect(
    installCodingAgent(standIn('wasm').box, 'claude'),
  ).rejects.toMatchObject({ code: 'unsupported' })
})

test('a sandbox without the runtime fetches the pinned one, or is refused without curl', async () => {
  const portable = standIn('container', 'portable')
  await installCodingAgent(portable.box, 'claude')
  expect(portable.ran[0]).toContain('uname -m')
  const present = standIn('container')
  await installCodingAgent(present.box, 'claude')
  expect(present.ran[0]).not.toContain('uname -m')
  await expect(
    installCodingAgent(standIn('container', 'missing').box, 'claude'),
  ).rejects.toMatchObject({ code: 'unsupported' })
})

test('a headless task runs the launcher with the prompt last', () => {
  const task = codingAgentTask('claude', 'Make a todo list')
  expect(task.command[0]).toBe(agentLauncher)
  expect(task.command).toContain('-p')
  expect(task.command.at(-1)).toBe('Make a todo list')
  expect(task.env).toEqual({ IS_SANDBOX: '1' })
  expect(codingAgentTask('codex', 'x').command.slice(1, 2)).toEqual(['exec'])
  expect(() => codingAgentTask('aider', 'x')).toThrow('claude, codex')
})

test('the built package shares one error class between its entry points', async () => {
  const root = new URL('..', import.meta.url).pathname
  const out = mkdtempSync(join(tmpdir(), 'hermitbox-sdk-build-'))
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    )
    const build = String(manifest.scripts.build)
      .split(' && ')[0]
      ?.replace('--outdir dist', `--outdir ${out}`)
    const built = Bun.spawnSync(['sh', '-c', build ?? 'false'], { cwd: root })
    expect(built.exitCode).toBe(0)
    const check = Bun.spawnSync([
      'node',
      '--input-type=module',
      '-e',
      `const sdk = await import(${JSON.stringify(join(out, 'index.js'))})
       const agents = await import(${JSON.stringify(join(out, 'coding-agents.js'))})
       try { agents.codingAgentTask('aider', 'x') } catch (error) { console.log(error instanceof sdk.HermitboxError) }`,
    ])
    expect(check.stdout.toString().trim()).toBe('true')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
