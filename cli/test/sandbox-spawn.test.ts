// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox spawn --expose`: one command starts a server, waits for its port on the
 * process it started and prints the process with its URL. */
import { expect, test } from 'bun:test'
import { HermitboxError, type Sandbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { seconds } from '../../sdk/typescript/src/duration.ts'
import { SDK_DEFAULTS } from '../../sdk/typescript/src/generated/defaults.ts'
import { field } from '../src/sandbox-field.ts'

const view = { id: 'proc', pid: 1, running: true, result: null }

/** A sandbox that records what it was asked, and whose process exits before its port answers
 * when `exits` is set, as the agent reports it. */
function box(asked: unknown[], exits = false) {
  return {
    spawn: async (command: string[], options: unknown) => {
      asked.push({ spawn: command, options })
      return {
        view,
        expose: async (port: number, wait: unknown) => {
          asked.push({ expose: port, wait })
          if (exits)
            throw new HermitboxError(
              StatusCodes.CONFLICT,
              'process_exited',
              'Process exited before it became ready',
            )
          return `https://box-${port}.test`
        },
      }
    },
  } as unknown as Sandbox
}

test('spawn --expose waits on the process it started and prints its URL', async () => {
  const asked: unknown[] = []
  const answer = await field(box(asked), 'spawn', [
    '--expose',
    '8000',
    '--http',
    '--path',
    '/health',
    '--timeout',
    '1m',
    '--',
    'python3',
    '-m',
    'http.server',
    '8000',
  ])
  expect(answer.result).toEqual({ ...view, url: 'https://box-8000.test' })
  expect(asked).toEqual([
    { spawn: ['python3', '-m', 'http.server', '8000'], options: {} },
    {
      expose: 8000,
      wait: { mode: 'http', path: '/health', timeout: seconds('1m') },
    },
  ])
})

test('spawn without --expose prints the process at once', async () => {
  const asked: unknown[] = []
  const answer = await field(box(asked), 'spawn', ['--', 'sleep', '60'])
  expect(answer.result).toEqual(view)
  expect(asked).toEqual([{ spawn: ['sleep', '60'], options: {} }])
})

test('spawn --expose fails as soon as the process exits', async () => {
  const asked: unknown[] = []
  await expect(
    field(box(asked, true), 'spawn', ['--expose', '8000', '--', 'false']),
  ).rejects.toMatchObject({ code: 'process_exited' })
  expect(asked.at(-1)).toEqual({
    expose: 8000,
    wait: {
      mode: 'tcp',
      path: undefined,
      timeout: SDK_DEFAULTS.runTimeoutSeconds,
    },
  })
})

test('spawn --expose takes a port number', async () => {
  await expect(
    field(box([]), 'spawn', ['--expose', 'web', '--', 'true']),
  ).rejects.toThrow('Usage: hermitbox sandbox spawn')
})
