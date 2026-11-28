// SPDX-License-Identifier: AGPL-3.0-only
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai'
import { generateText, type LanguageModel, stepCountIs } from 'ai'

export function readProject(model: LanguageModel, box: Sandbox) {
  return generateText({
    model,
    prompt: 'Read README.md and summarize the project.',
    tools: hermitboxTools(box, { readOnly: true }),
    stopWhen: stepCountIs(3),
  })
}
