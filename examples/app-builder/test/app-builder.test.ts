// SPDX-License-Identifier: Apache-2.0
/** The app builder's parts that need no Hermitbox: choosing the agent and its keys, reading
 * agents' output, and the scripted agent editing a starter project as it would in a sandbox.
 * control/e2e/app-builder.e2e.test.ts runs the whole builder against a real deployment. */
import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentTurn, chooseAgent, readStep } from '../agents.ts'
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
