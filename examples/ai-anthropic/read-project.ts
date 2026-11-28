// SPDX-License-Identifier: AGPL-3.0-only
import type Anthropic from '@anthropic-ai/sdk'
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai/anthropic'

export function readProject(client: Anthropic, model: string, box: Sandbox) {
  return client.beta.messages.toolRunner({
    model,
    thread: false,
    max_tokens: 128,
    max_iterations: 2,
    messages: [{ role: 'user', content: 'Read notes.txt.' }],
    tools: hermitboxTools(box, { readOnly: true, allow: ['sandbox_read'], cwd: 'project' }),
  })
}
