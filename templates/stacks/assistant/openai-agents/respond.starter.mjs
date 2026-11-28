// SPDX-License-Identifier: Apache-2.0
import { Agent, OpenAIChatCompletionsModel, Runner } from '@openai/agents'
import OpenAI from 'openai'

export async function respond(baseURL, instructions, prompt, signal) {
  // The SDK requires the field to be present. The local inference server needs no account.
  const local = new OpenAI({ baseURL, apiKey: 'local', maxRetries: 0 })
  const agent = new Agent({
    name: 'Local assistant', instructions, model: new OpenAIChatCompletionsModel(local, 'smollm2'),
    modelSettings: { maxTokens: 40, temperature: 0 },
  })
  const result = await new Runner({ tracingDisabled: true }).run(agent, prompt, { maxTurns: 1, signal })
  return result.finalOutput
}
