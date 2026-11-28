// SPDX-License-Identifier: AGPL-3.0-only
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai/langchain'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { createAgent } from 'langchain'

export function readProject(model: BaseChatModel, box: Sandbox) {
  const tools = hermitboxTools(box, { readOnly: true, allow: ['sandbox_read'], cwd: 'project' })
  return createAgent({ model, tools }).invoke(
    { messages: [{ role: 'user', content: 'Read notes.txt.' }] }, { recursionLimit: 5 },
  )
}
