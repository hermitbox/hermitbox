// SPDX-License-Identifier: Apache-2.0
/** Present the sandbox catalog as OpenAI Agents function tools. */
import { tool } from '@openai/agents'
import { toolParameters } from './ai-json-schema.ts'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export function hermitboxTools(box: Sandbox, options: SandboxToolOptions = {}) {
  return Object.entries(sandboxTools(box, options)).map(
    ([name, definition]) => {
      const parameters = toolParameters(definition.inputSchema)
      const fn = tool({
        name,
        description: definition.description,
        parameters,
        execute: (input, _context, details) =>
          definition.execute(input, details?.signal),
      })
      // Strict provider schemas require every property. Keep the catalog's optional inputs
      // on the wire; the shared executor still validates every call as a closed object.
      fn.strict = false
      fn.parameters = parameters
      return fn
    },
  )
}
