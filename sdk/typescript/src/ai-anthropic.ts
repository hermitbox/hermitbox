// SPDX-License-Identifier: Apache-2.0
/** Run bound sandbox tools in Anthropic's Messages tool runner. */
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool'
import { toolParameters } from './ai-json-schema.ts'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export function hermitboxTools(
  box: Sandbox,
  options: SandboxToolOptions = {},
): BetaRunnableTool<unknown>[] {
  return Object.entries(sandboxTools(box, options)).map(
    ([name, definition]) => ({
      name,
      description: definition.description,
      input_schema: toolParameters(definition.inputSchema),
      parse: (input) => input,
      run: async (input, context) =>
        JSON.stringify(
          await definition.execute(input, context?.signal ?? undefined),
        ),
    }),
  )
}
