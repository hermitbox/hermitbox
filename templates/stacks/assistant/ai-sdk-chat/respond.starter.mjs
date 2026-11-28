// SPDX-License-Identifier: Apache-2.0
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText } from 'ai'

export async function respond(baseURL, instructions, prompt, abortSignal) {
  const provider = createOpenAICompatible({ name: 'local', baseURL })
  const { text } = await generateText({
    model: provider.chatModel('smollm2'), system: instructions, prompt,
    maxOutputTokens: 40, temperature: 0, maxRetries: 0, abortSignal,
  })
  return text
}
