// SPDX-License-Identifier: Apache-2.0
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { Agent } from '@mastra/core/agent'

export async function respond(baseURL, instructions, prompt, abortSignal) {
  const provider = createOpenAICompatible({ name: 'local', baseURL })
  const agent = new Agent({
    id: 'local-assistant', name: 'Local assistant', instructions, model: provider.chatModel('smollm2'),
  })
  const result = await agent.generate(prompt, {
    maxSteps: 1, modelSettings: { maxOutputTokens: 40, temperature: 0 }, abortSignal,
  })
  return result.text
}
