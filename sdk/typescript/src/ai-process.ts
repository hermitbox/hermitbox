// SPDX-License-Identifier: Apache-2.0
/** Run the application’s selected tasks on its sandbox and retain only their process handles. */
import { z } from 'zod/v3'
import { output, type Process } from './agent.ts'
import { SDK_DEFAULTS } from './generated/defaults.ts'
import type { Sandbox } from './handles.ts'

const command = z.array(z.string()).min(1).max(256)
export const processTools = {
  sandbox_run: {
    description: 'Run a command and collect its bounded output',
    inputSchema: { command },
    readOnly: false,
  },
  sandbox_start: {
    description: 'Start a background process and return its ID',
    inputSchema: { command },
    readOnly: false,
  },
  sandbox_output: {
    description: 'Collect bounded output from a process started by these tools',
    inputSchema: { process: z.string().min(1) },
    readOnly: false,
  },
  sandbox_expose: {
    description: 'Expose an application using a preallocated spare port',
    inputSchema: { port: z.number().int().min(1).max(65535) },
    readOnly: false,
  },
}

async function* collect(proc: Process, signal?: AbortSignal) {
  let remaining: number = SDK_DEFAULTS.fileChunkBytes
  const captured = { stdout: '', stderr: '', truncated: false }
  const encoder = new TextEncoder()
  for await (const event of output(proc.events(signal))) {
    if (event.type === 'exit') {
      const { type, ...status } = event
      yield {
        id: proc.id,
        ...status,
        ...captured,
        ...(captured.truncated
          ? {
              note: 'Read this process’s retained output with sandbox.processes() and its events stream.',
            }
          : {}),
      }
      return
    }
    const bytes = encoder.encode(event.data)
    const kept = bytes.subarray(0, remaining)
    const data =
      kept.length === bytes.length
        ? event.data
        : new TextDecoder().decode(kept, { stream: true })
    captured[event.type] += data
    captured.truncated ||= event.truncated || kept.length < bytes.length
    remaining -= kept.length
    if (data) yield { id: proc.id, stream: event.type, data }
  }
  throw new Error('Process output ended before the exit status')
}

async function* observe(proc: Process, signal?: AbortSignal) {
  let termination: Promise<void> | undefined
  let exited = false
  const stop = () => {
    if (exited) return
    termination ??= proc.kill()
    // Retain a rejection for the caller even when the output request is still closing.
    void termination.catch(() => {})
  }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    if (signal?.aborted) stop()
    signal?.throwIfAborted()
    for await (const result of collect(proc, signal)) {
      signal?.throwIfAborted()
      if ('code' in result) exited = true
      yield result
    }
  } finally {
    signal?.removeEventListener('abort', stop)
    if (!exited) stop()
    await termination
  }
}

export function projectProcesses(
  box: Sandbox,
  commands: readonly (readonly string[])[],
  ports: readonly number[],
) {
  const allowed = new Set(commands.map((argv) => JSON.stringify(argv)))
  const previews = new Set(ports)
  const started = new Map<string, Process>()
  async function spawn(
    command: string[],
    background: boolean,
    signal?: AbortSignal,
  ) {
    if (!allowed.has(JSON.stringify(command)))
      throw new Error('Command is outside the selected project tasks')
    const proc = await box.spawn(
      command,
      background ? {} : { timeout: SDK_DEFAULTS.runTimeoutSeconds },
    )
    if (signal?.aborted) {
      await proc.kill()
      signal.throwIfAborted()
    }
    return proc
  }
  return {
    async *run(command: string[], signal?: AbortSignal) {
      const proc = await spawn(command, false, signal)
      yield* observe(proc, signal)
    },
    async start(command: string[], signal?: AbortSignal) {
      const proc = await spawn(command, true, signal)
      started.set(proc.id, proc)
      return { id: proc.id }
    },
    async *output(id: string, signal?: AbortSignal) {
      const proc = started.get(id)
      if (!proc) throw new Error('Process was not started by these tools')
      yield* observe(proc, signal)
    },
    async expose(port: number) {
      if (!previews.has(port))
        throw new Error('Port is outside the selected project previews')
      return { url: await box.expose(port) }
    },
  }
}
