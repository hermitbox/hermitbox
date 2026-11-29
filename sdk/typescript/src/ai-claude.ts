// SPDX-License-Identifier: Apache-2.0
/** Native Claude Agent SDK tools for a caller-owned in-process MCP server. */
import { tool } from '@anthropic-ai/claude-agent-sdk/core'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export function hermitboxTools(box: Sandbox, options: SandboxToolOptions = {}) {
  return Object.entries(sandboxTools(box, options)).map(([name, definition]) =>
    tool(
      name,
      definition.description,
      definition.inputSchema.shape,
      async (args, extra) => {
        const signal =
          extra && typeof extra === 'object' && 'signal' in extra
            ? extra.signal
            : undefined
        const result = await definition.execute(
          args,
          signal instanceof AbortSignal ? signal : undefined,
        )
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: !!result && typeof result === 'object' && 'error' in result,
        }
      },
    ),
  )
}
