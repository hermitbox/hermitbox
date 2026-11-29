// SPDX-License-Identifier: Apache-2.0
/** Ship the SDK tool catalog to Python from the same declarations used by the TypeScript adapters. */
import { readFileSync, writeFileSync } from 'node:fs'
import { z } from 'zod/v3'
import {
  type SandboxToolName,
  toolDefinitions,
  toolScope,
} from './src/ai-catalog.ts'
import { toolParameters } from './src/ai-json-schema.ts'

const definitions = Object.fromEntries(
  Object.entries(toolDefinitions).map(([name, tool]) => [
    name,
    {
      description: tool.description,
      readOnly: tool.readOnly,
      scope: toolScope(name as SandboxToolName),
      parameters: toolParameters(z.object(tool.inputSchema).strict()),
    },
  ]),
)
const target = new URL('../python/src/hermitbox/ai/tools.json', import.meta.url)
const contents = `${JSON.stringify(definitions, null, 2)}\n`
switch (process.argv[2]) {
  case 'generate':
    writeFileSync(target, contents)
    break
  case 'check':
    if (readFileSync(target, 'utf8') !== contents)
      throw new Error('Python tool schema drift')
    break
  default:
    throw new Error('Pass generate or check')
}
