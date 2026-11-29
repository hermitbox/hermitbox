// SPDX-License-Identifier: Apache-2.0
/** Run LangChain's scripted model through a LangGraph tool node and the real sandbox file client. */
import { expect, test } from 'bun:test'
import { FakeToolCallingModel } from 'langchain'
import { readProject } from '../../../examples/ai-langchain/read-project.ts'
import { Hermitbox } from '../src/index.ts'

const adapter = 'hermitbox/ai/langchain'

test('the LangGraph agent passes scoped file contents to its next model turn', async () => {
  const paths: string[] = []
  const box = await new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/box')
        return Response.json({
          id: 'box',
          state: 'sleeping',
          isolation: 'process',
        })
      if (url.pathname !== '/v1/sandboxes/box/data/content')
        throw new Error('Unexpected sandbox request')
      paths.push(url.searchParams.get('path') ?? '')
      return new Response('Ready for release')
    }) as typeof fetch,
  }).sandbox('box', { wake: false })
  const { hermitboxTools } = await import(adapter)
  const tools = hermitboxTools(box, {
    readOnly: true,
    allow: ['sandbox_read', 'sandbox_write'],
    cwd: 'project',
  })
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
    'sandbox_read',
  ])
  const model = new FakeToolCallingModel({
    toolCalls: [
      [{ name: 'sandbox_read', args: { path: 'notes.txt' }, id: 'read-1' }],
      [],
    ],
  })
  const result = await readProject(model, box)
  expect(JSON.stringify(result.messages.at(-1)?.content)).toContain(
    'Ready for release',
  )
  expect(paths).toEqual(['project/notes.txt'])
})
