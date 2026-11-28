// SPDX-License-Identifier: Apache-2.0
/** LlamaIndex function tools for a sandbox and its selected capabilities. */
import { FunctionTool } from '@llamaindex/core/tools'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export function hermitboxTools(box: Sandbox, options: SandboxToolOptions = {}) {
  return Object.entries(sandboxTools(box, options)).map(([name, definition]) =>
    FunctionTool.from({
      name,
      description: definition.description,
      parameters: definition.inputSchema,
      execute: async (args) => JSON.stringify(await definition.execute(args)),
    }),
  )
}
