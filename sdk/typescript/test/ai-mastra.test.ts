// SPDX-License-Identifier: Apache-2.0
/** Use Mastra's scripted model and agent runner to consume an actual sandbox tool result. */
import { expect, test } from 'bun:test'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import { readProject } from '../../../examples/ai-mastra/read-project.ts'
import { readableBox } from './ai-box.ts'

const adapter = 'hermitbox/ai/mastra'
test('Mastra delivers the selected sandbox tool result to the model', async () => {
  const { box, paths } = await readableBox('Build passed')
  const { hermitboxTools } = await import(adapter)
  const tools = hermitboxTools(box, {
    readOnly: true,
    cwd: 'project',
    allow: ['sandbox_read', 'sandbox_write'],
  })
  expect(Object.keys(tools)).toEqual(['sandbox_read'])
  let turns = 0
  const model = new MastraLanguageModelV2Mock({
    doGenerate: async (request) => {
      turns++
      if (turns === 2)
        expect(JSON.stringify(request.prompt)).toContain('Build passed')
      return {
        content:
          turns === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'read-1',
                  toolName: 'sandbox_read',
                  input: JSON.stringify({ path: 'notes.txt' }),
                },
              ]
            : [{ type: 'text', text: 'Ready.' }],
        finishReason: turns === 1 ? 'tool-calls' : 'stop',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        warnings: [],
      }
    },
  })
  const answer = await readProject(model, box)
  expect(answer.text).toBe('Ready.')
  expect(turns).toBe(2)
  expect(paths).toEqual(['project/notes.txt'])
})
