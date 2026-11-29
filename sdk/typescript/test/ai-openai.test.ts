// SPDX-License-Identifier: Apache-2.0
/** Run the OpenAI Agents SDK end to end with an offline scripted model and a bound file reader. */
import { expect, test } from 'bun:test'
import { type Model, Usage } from '@openai/agents'
import { readProject } from '../../../examples/ai-openai/read-project.ts'
import { Hermitbox } from '../src/index.ts'

const adapter = 'hermitbox/ai/openai'

test('the OpenAI runner sends the bound file result to its next model turn', async () => {
  const requested: string[] = []
  const client = new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/openai')
        return Response.json({ id: 'openai', state: 'sleeping', endpoints: [] })
      if (url.pathname !== '/v1/sandboxes/openai/data/content')
        throw new Error('Unexpected sandbox request')
      requested.push(url.searchParams.get('path') ?? '')
      return new Response('The failing package is widgets.')
    }) as typeof fetch,
  })
  const box = await client.sandbox('openai', { wake: false })
  const { hermitboxTools } = await import(adapter)
  const tools = hermitboxTools(box, {
    readOnly: true,
    allow: ['sandbox_read', 'sandbox_write'],
    cwd: 'project',
  })
  let turns = 0
  const model: Model = {
    async getResponse(request) {
      turns++
      if (turns === 1) {
        expect(request.tools.map((tool) => tool.name)).toEqual(['sandbox_read'])
        return {
          usage: new Usage(),
          output: [
            {
              type: 'function_call',
              name: 'sandbox_read',
              callId: 'notes',
              arguments: JSON.stringify({ path: 'notes.txt' }),
            },
          ],
        }
      }
      expect(JSON.stringify(request.input)).toContain(
        'The failing package is widgets.',
      )
      return {
        usage: new Usage(),
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Report ready.' }],
          },
        ],
      }
    },
    getStreamedResponse() {
      throw new Error('Unexpected streaming request')
    },
  }
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
    'sandbox_read',
  ])
  const listTool = hermitboxTools(box).find(
    (tool: { name: string }) => tool.name === 'sandbox_list_files',
  )
  expect(listTool.parameters).toMatchObject({
    required: [],
    additionalProperties: false,
  })
  const result = await readProject(model, box)
  expect(turns).toBe(2)
  expect(result.finalOutput).toBe('Report ready.')
  expect(requested).toEqual(['project/notes.txt'])
})
