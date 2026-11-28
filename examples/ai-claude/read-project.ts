// SPDX-License-Identifier: AGPL-3.0-only
import { createSdkMcpServer, type Options, query } from '@anthropic-ai/claude-agent-sdk/core'
import type { Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai/claude'

export function projectReader(box: Sandbox) {
  const tools = hermitboxTools(box, { readOnly: true, allow: ['sandbox_read'], cwd: 'project' })
  const server = createSdkMcpServer({ name: 'hermitbox', tools })
  const options = {
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    allowedTools: ['mcp__hermitbox__sandbox_read'],
    mcpServers: { hermitbox: server },
  } satisfies Options
  return options
}

export function readProject(box: Sandbox) {
  return query({ prompt: 'Read notes.txt.', options: projectReader(box) })
}
