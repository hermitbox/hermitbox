// SPDX-License-Identifier: Apache-2.0
/** Sandbox file tool declarations for the MCP and model adapters. Paths are relative to the
 * sandbox data directory, whose agent and node enforce the no-follow filesystem walk. */
import { z } from 'zod/v3'
import { SDK_DEFAULTS } from './generated/defaults.ts'
import type { Sandbox } from './handles.ts'

const path = z.string().max(4096)
export const fileTools = {
  sandbox_read: {
    readOnly: true,
    description: 'Read a UTF-8 file with bounded output',
    inputSchema: { path },
  },
  sandbox_write: {
    readOnly: false,
    description: 'Write a UTF-8 file',
    inputSchema: { path, text: z.string().max(SDK_DEFAULTS.captureBytes) },
  },
  sandbox_list_files: {
    readOnly: true,
    description: 'List files in a sandbox directory',
    inputSchema: { path: path.default('.') },
  },
  sandbox_search: {
    readOnly: true,
    description: 'Search UTF-8 sandbox files for a regular expression',
    inputSchema: {
      path: path.default('.'),
      pattern: z.string().min(1).max(SDK_DEFAULTS.fileChunkBytes),
    },
  },
}

export function filePath(directory: string, name: string) {
  const parts: string[] = []
  for (const component of [directory, name]) {
    if (
      component.startsWith('/') ||
      component.includes('\0') ||
      component.split('/').includes('..')
    )
      throw new Error('Expected a path inside the selected sandbox directory')
    parts.push(...component.split('/').filter((part) => part && part !== '.'))
  }
  return parts.join('/') || '.'
}

export async function readFileText(
  box: Sandbox,
  path: string,
  limit: number,
  signal?: AbortSignal,
) {
  const reader = (await box.files.readStream(path, signal)).getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let text = ''
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return { text: text + decoder.decode() }
      const remaining = limit - size
      text += decoder.decode(part.value.subarray(0, remaining), {
        stream: true,
      })
      if (part.value.byteLength > remaining)
        return {
          text,
          truncated: true,
          path,
          note: 'Read the full file with sandbox.files.readStream(path).',
        }
      size += part.value.byteLength
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

/** Keep whole entries and identify the path for retrieving the full SDK result. */
export function boundedRows<T>(rows: T[], path: string, operation: string) {
  let size = 0
  const encoder = new TextEncoder()
  for (const [index, row] of rows.entries()) {
    size += encoder.encode(JSON.stringify(row)).byteLength + 1
    if (size > SDK_DEFAULTS.fileChunkBytes)
      return {
        entries: rows.slice(0, index),
        truncated: true,
        path,
        note: `Use sandbox.files.${operation} for the full result.`,
      }
  }
  return { entries: rows }
}
