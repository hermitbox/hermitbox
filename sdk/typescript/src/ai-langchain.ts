// SPDX-License-Identifier: Apache-2.0
/** Native LangChain structured tools for graph-backed agents and individual tool nodes. */
import { tool } from '@langchain/core/tools'
import type { Sandbox } from './handles.ts'
import { type SandboxToolOptions, sandboxTools } from './model-tools.ts'

export function hermitboxTools(box: Sandbox, options: SandboxToolOptions = {}) {
  return Object.entries(sandboxTools(box, options)).map(([name, definition]) =>
    tool(
      (args, runtime) => {
        const writer =
          'writer' in runtime && typeof runtime.writer === 'function'
            ? runtime.writer
            : undefined
        return definition.execute(args, runtime.signal, writer)
      },
      {
        name,
        description: definition.description,
        schema: definition.inputSchema,
      },
    ),
  )
}
