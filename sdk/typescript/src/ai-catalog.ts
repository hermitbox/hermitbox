// SPDX-License-Identifier: Apache-2.0
/** Source declarations for the tools shared by MCP and sandbox-bound AI adapters. */
import { z } from 'zod/v3'
import { fileTools } from './ai-files.ts'
import { processTools } from './ai-process.ts'

export const lifecycleTools = {
  sandbox_snapshot: {
    readOnly: false,
    description: 'Snapshot sandbox data',
    inputSchema: {},
  },
  sandbox_fork: {
    readOnly: false,
    description: 'Fork a snapshot into a new sandbox',
    inputSchema: {
      snapshot: z.string().min(1).max(128),
      key: z.string().optional(),
    },
  },
  sandbox_sleep: {
    readOnly: false,
    description: 'Put the sandbox to sleep',
    inputSchema: {},
  },
  sandbox_wake: {
    readOnly: false,
    description: 'Wake the sandbox',
    inputSchema: {},
  },
}

export const toolDefinitions = {
  ...fileTools,
  ...lifecycleTools,
  ...processTools,
}
export type SandboxToolName = keyof typeof toolDefinitions

export function toolScope(name: SandboxToolName) {
  return Object.hasOwn(fileTools, name) ? 'directory' : 'sandbox'
}
