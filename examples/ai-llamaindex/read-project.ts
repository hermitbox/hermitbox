// SPDX-License-Identifier: AGPL-3.0-only
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai/llamaindex'
import { agent, type FunctionAgentParams } from '@llamaindex/workflow'

export function readProject(llm: FunctionAgentParams['llm'], box: Sandbox) {
  const tools = hermitboxTools(box, { readOnly: true, allow: ['sandbox_read'], cwd: 'project' })
  return agent({ tools, llm }).run('Read notes.txt.')
}
