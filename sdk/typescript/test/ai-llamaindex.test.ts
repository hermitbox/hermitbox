// SPDX-License-Identifier: Apache-2.0
/** Exercise a LlamaIndex workflow and inspect the model's second tool-aware turn. */
import { expect, spyOn, test } from 'bun:test'
import { MockLLM } from '@llamaindex/core/llms/mock'
import { readProject } from '../../../examples/ai-llamaindex/read-project.ts'
import { readableBox } from './ai-box.ts'

const adapter = 'hermitbox/ai/llamaindex'
test('LlamaIndex returns the selected sandbox file to the model', async () => {
  const { box, paths } = await readableBox('Green build')
  const { hermitboxTools } = await import(adapter)
  const tools = hermitboxTools(box, {
    readOnly: true,
    cwd: 'project',
    allow: ['sandbox_read', 'sandbox_write'],
  })
  expect(
    tools.map((item: { metadata: { name: string } }) => item.metadata.name),
  ).toEqual(['sandbox_read'])
  const model = new MockLLM({ responseMessage: 'Ready.', timeBetweenToken: 0 })
  const turns = spyOn(model, 'chat')
  Object.defineProperty(model.options, 'mockToolCallResponse', {
    get: () =>
      turns.mock.calls.length === 1
        ? {
            toolCalls: [
              {
                name: 'sandbox_read',
                input: { path: 'notes.txt' },
                id: 'read-1',
              },
            ],
          }
        : undefined,
  })
  const result = await readProject(model, box)
  expect(result.data.result).toBe('Ready.')
  expect(turns.mock.calls).toHaveLength(2)
  expect(JSON.stringify(turns.mock.calls[1]?.[0].messages)).toContain(
    'Green build',
  )
  expect(paths).toEqual(['project/notes.txt'])
})
