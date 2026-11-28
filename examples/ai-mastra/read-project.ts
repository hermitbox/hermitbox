// SPDX-License-Identifier: AGPL-3.0-only
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai/mastra'
import { Agent } from '@mastra/core/agent'

export function readProject(model: ConstructorParameters<typeof Agent>[0]['model'], box: Sandbox) {
  const tools = hermitboxTools(box, { readOnly: true, allow: ['sandbox_read'], cwd: 'project' })
  const agent = new Agent({ id: 'reader', name: 'Project reader', instructions: 'Read notes.txt.', model, tools })
  return agent.generate('Read notes.txt.', { maxSteps: 2 })
}
