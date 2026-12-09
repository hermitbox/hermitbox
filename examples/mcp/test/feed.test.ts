// SPDX-License-Identifier: AGPL-3.0-only
/** `feed.ts`: the page's line for each call, read from Hermitbox's MCP server's answers. */
import { expect, test } from 'bun:test'
import { answered, asked, callEvents, toolCalls } from '../src/feed.ts'

test('a run shows its command, its exit and what it printed', () => {
  expect(asked('sandbox_run', { command: ['sh', '-c', 'ls'] })).toBe('sh -c ls')
  expect(asked('sandbox_run', { command: 'uname -a' })).toBe('uname -a')
  expect(
    answered(
      'sandbox_run',
      JSON.stringify({ stdout: 'a\n', stderr: '', code: 0 }),
      true,
    ),
  ).toBe('exit 0\na\n')
})

test('files, ports, snapshots and errors read as what they are', () => {
  expect(asked('sandbox_write', { path: 'a.txt', text: 'hello' })).toBe(
    'a.txt (5 characters)',
  )
  expect(answered('sandbox_write', 'null', true)).toBe('done')
  expect(asked('sandbox_write', { path: 'b', text: 'x' })).toBe(
    'b (1 character)',
  )
  expect(
    answered('sandbox_list', JSON.stringify({ sandboxes: [{}] }), true),
  ).toBe('1 sandbox')
  expect(
    answered('sandbox_list', JSON.stringify({ sandboxes: [{}, {}] }), true),
  ).toBe('2 sandboxes')
  expect(asked('sandbox_expose', { port: 8080 })).toBe('port 8080')
  expect(answered('sandbox_expose', JSON.stringify('https://h/p'), true)).toBe(
    'https://h/p',
  )
  expect(
    answered(
      'sandbox_list_files',
      JSON.stringify([{ name: 'a' }, { name: 'b' }]),
      true,
    ),
  ).toBe('a  b')
  expect(
    answered(
      'sandbox_snapshot',
      JSON.stringify({ id: 's1', sizeBytes: 3 }),
      true,
    ),
  ).toBe('s1')
  expect(
    answered('sandbox_run', JSON.stringify({ error: 'busy' }), false),
  ).toBe('busy')
})

test('each tool call in a batch is matched to its answer by id', () => {
  const calls = toolCalls([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'sandbox_read', arguments: { id: 'x', path: 'a' } },
    },
  ])
  expect(calls).toEqual([
    { id: 2, tool: 'sandbox_read', args: { id: 'x', path: 'a' } },
  ])
  const [line] = callEvents(
    calls,
    [
      {
        id: 2,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ text: 'hi' }) }],
        },
      },
    ],
    1,
    5,
  )
  expect(line).toEqual({
    kind: 'call',
    at: 1,
    tool: 'sandbox_read',
    sandbox: 'x',
    asked: 'a',
    answer: 'hi',
    ok: true,
    ms: 5,
  })
})
