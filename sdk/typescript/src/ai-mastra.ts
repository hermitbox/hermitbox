// SPDX-License-Identifier: Apache-2.0
/** A Mastra tool record bound to the selected sandbox. */
import { createTool } from '@mastra/core/tools'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export function hermitboxTools(box: Sandbox, options: SandboxToolOptions = {}) {
  return Object.fromEntries(
    Object.entries(sandboxTools(box, options)).map(([name, definition]) => [
      name,
      createTool({
        id: name,
        description: definition.description,
        inputSchema: definition.inputSchema,
        execute: (args, context) =>
          definition.execute(
            args,
            context?.abortSignal,
            context?.writer?.write.bind(context.writer),
          ),
      }),
    ]),
  )
}
