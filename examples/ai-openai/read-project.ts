// SPDX-License-Identifier: AGPL-3.0-only
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai/openai'
import { Agent, type Model, Runner } from '@openai/agents'

export function readProject(model: Model, box: Sandbox) {
  const agent = new Agent({
    name: 'Project reader',
    model,
    tools: hermitboxTools(box, { readOnly: true, allow: ['sandbox_read'], cwd: 'project' }),
  })
  return new Runner({ tracingDisabled: true }).run(agent, 'Read notes.txt.', { maxTurns: 2 })
}
