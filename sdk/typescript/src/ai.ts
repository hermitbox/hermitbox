// SPDX-License-Identifier: Apache-2.0
/** Present the bound sandbox catalog as tools for Vercel's AI SDK. */
import { type ToolSet, tool } from 'ai'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export type { SandboxToolOptions } from './model-tools.ts'

export function hermitboxTools(
  box: Sandbox,
  options: SandboxToolOptions = {},
): ToolSet {
  const tools: ToolSet = {}
  for (const [name, definition] of Object.entries(sandboxTools(box, options))) {
    tools[name] = tool({
      description: definition.description,
      inputSchema: definition.inputSchema,
      execute: (args, { abortSignal }) =>
        name === 'sandbox_run' || name === 'sandbox_output'
          ? definition.stream(args, abortSignal)
          : definition.execute(args, abortSignal),
    })
  }
  return tools
}
