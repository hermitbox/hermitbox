// SPDX-License-Identifier: Apache-2.0
/** The real Anthropic Messages runner exchanges both tool-use turns with an offline HTTP peer. */
import { expect, test } from 'bun:test'
import Anthropic from '@anthropic-ai/sdk'
import { readProject } from '../../../examples/ai-anthropic/read-project.ts'
import { Hermitbox } from '../src/index.ts'

const adapter = 'hermitbox/ai/anthropic'

test('the Anthropic runner forwards only the selected tools and returns a sandbox file result', async () => {
  const paths: string[] = []
  const box = await new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/box')
        return Response.json({ id: 'box', state: 'sleeping' })
      if (url.pathname !== '/v1/sandboxes/box/data/content')
        throw new Error('Unexpected sandbox request')
      paths.push(url.searchParams.get('path') ?? '')
      return new Response('Release checklist')
    }) as typeof fetch,
  }).sandbox('box', { wake: false })
  const { hermitboxTools } = await import(adapter)
  let turns = 0
  const messages = new Anthropic({
    apiKey: 'scripted',
    baseURL: 'http://model.test',
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      expect(new URL(request.url).origin).toBe('http://model.test')
      const body = await request.json()
      expect(body.tools.map((item: { name: string }) => item.name)).toEqual([
        'sandbox_read',
      ])
      turns++
      if (turns === 2)
        expect(JSON.stringify(body.messages.at(-1))).toContain(
          'Release checklist',
        )
      if (turns > 2) throw new Error('Unexpected extra model turn')
      return Response.json({
        id: `turn-${turns}`,
        type: 'message',
        role: 'assistant',
        model: 'scripted',
        content:
          turns === 1
            ? [
                {
                  type: 'tool_use',
                  id: 'read-1',
                  name: 'sandbox_read',
                  input: { path: 'notes.txt' },
                },
              ]
            : [{ type: 'text', text: 'Summary ready.', citations: null }],
        stop_reason: turns === 1 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    },
  })
  const selected = hermitboxTools(box, {
    readOnly: true,
    allow: ['sandbox_read', 'sandbox_write'],
  })
  expect(selected.map((tool: { name: string }) => tool.name)).toEqual([
    'sandbox_read',
  ])
  const result = await readProject(messages, 'scripted', box)
  expect(turns).toBe(2)
  expect(paths).toEqual(['project/notes.txt'])
  expect(result.content).toEqual([
    { type: 'text', text: 'Summary ready.', citations: null },
  ])
})
