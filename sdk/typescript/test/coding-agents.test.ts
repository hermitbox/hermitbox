// SPDX-License-Identifier: Apache-2.0
/** Installing a coding agent into an existing sandbox and giving it one headless task. */
import { expect, test } from 'bun:test'
import {
  agentLauncher,
  codingAgentTask,
  installCodingAgent,
} from '../src/coding-agents.ts'
import type { Sandbox } from '../src/index.ts'

function standIn(isolation: string) {
  const ran: string[] = []
  const box = {
    isolation,
    files: { mkdir: async () => undefined },
    write: async () => undefined,
    execLimitSeconds: async () => undefined,
    run: async (command: string) => {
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

test('a headless task runs the launcher with the prompt last', () => {
  const task = codingAgentTask('claude', 'Make a todo list')
  expect(task.command[0]).toBe(agentLauncher)
  expect(task.command).toContain('-p')
  expect(task.command.at(-1)).toBe('Make a todo list')
  expect(task.env).toEqual({ IS_SANDBOX: '1' })
  expect(codingAgentTask('codex', 'x').command.slice(1, 2)).toEqual(['exec'])
  expect(() => codingAgentTask('aider', 'x')).toThrow('claude, codex')
})
