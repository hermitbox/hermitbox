// SPDX-License-Identifier: Apache-2.0
/** Framework-independent sandbox tools. Each definition closes over one sandbox. The caller
 * selects capabilities when constructing the catalog; model input cannot change that choice. */
import { z } from 'zod/v3'
import {
  lifecycleTools,
  type SandboxToolName,
  toolDefinitions,
  toolScope,
} from './ai-catalog.ts'
import { boundedRows, filePath, fileTools, readFileText } from './ai-files.ts'
import { processTools, projectProcesses } from './ai-process.ts'
import { SDK_DEFAULTS } from './generated/defaults.ts'
import type { Sandbox } from './handles.ts'

export type SandboxToolOptions = {
  readOnly?: boolean
  allow?: readonly SandboxToolName[]
  /** A sandbox data directory. A subdirectory limits the catalog to file tools under it. */
  cwd?: string
  /** Exact argument vectors of project tasks the host offers to the model. */
  commands?: readonly (readonly string[])[]
  /** Ports that can be exposed through this sandbox’s own preview service. */
  ports?: readonly number[]
}

function bind<S extends z.ZodRawShape>(
  definition: { description: string; inputSchema: S },
  operation: (
    args: z.infer<z.ZodObject<S>>,
    signal?: AbortSignal,
  ) => Promise<unknown> | AsyncIterable<unknown>,
) {
  const inputSchema = z.object(definition.inputSchema).strict()
  async function* stream(args: unknown, signal?: AbortSignal) {
    const parsed = inputSchema.safeParse(args)
    if (!parsed.success) {
      yield { error: 'Invalid tool arguments' }
      return
    }
    try {
      signal?.throwIfAborted()
      const result = operation(parsed.data, signal)
      if (Symbol.asyncIterator in result) yield* result
      else yield await result
    } catch (error) {
      yield {
        error: error instanceof Error ? error.message : 'Sandbox tool failed',
      }
    }
  }
  return {
    description: definition.description,
    inputSchema,
    stream,
    async execute(
      args: unknown,
      signal?: AbortSignal,
      onOutput?: (frame: unknown) => void | Promise<void>,
    ) {
      let final: unknown
      for await (const value of stream(args, signal)) {
        if (
          onOutput &&
          value &&
          typeof value === 'object' &&
          'stream' in value &&
          'data' in value
        )
          await onOutput(value)
        final = value
      }
      return final
    },
  }
}

export function sandboxTools(box: Sandbox, options: SandboxToolOptions = {}) {
  const directory = filePath('.', options.cwd ?? '.')
  const processes = projectProcesses(
    box,
    options.commands ?? [],
    options.ports ?? [],
  )
  const selected = (name: SandboxToolName) =>
    (!Object.hasOwn(processTools, name) ||
      (name === 'sandbox_expose'
        ? !!options.ports?.length
        : !!options.commands?.length)) &&
    (directory === '.' || toolScope(name) === 'directory') &&
    (!options.readOnly || toolDefinitions[name].readOnly) &&
    (!options.allow || options.allow.includes(name))
  const tools = {
    sandbox_run: bind(processTools.sandbox_run, ({ command }, signal) =>
      processes.run(command, signal),
    ),
    sandbox_start: bind(processTools.sandbox_start, ({ command }, signal) =>
      processes.start(command, signal),
    ),
    sandbox_output: bind(processTools.sandbox_output, ({ process }, signal) =>
      processes.output(process, signal),
    ),
    sandbox_expose: bind(processTools.sandbox_expose, ({ port }) =>
      processes.expose(port),
    ),
    sandbox_read: bind(fileTools.sandbox_read, ({ path }, signal) =>
      readFileText(
        box,
        filePath(directory, path),
        SDK_DEFAULTS.fileChunkBytes,
        signal,
      ),
    ),
    sandbox_write: bind(fileTools.sandbox_write, async ({ path, text }) => {
      await box.files.write(filePath(directory, path), text)
      return { written: true }
    }),
    sandbox_list_files: bind(fileTools.sandbox_list_files, async ({ path }) => {
      const full = filePath(directory, path)
      return boundedRows(await box.files.list(full), full, 'list')
    }),
    sandbox_search: bind(
      fileTools.sandbox_search,
      async ({ path, pattern }) => {
        const full = filePath(directory, path)
        const matches = await box.files.grep(pattern, { paths: [full] })
        const prefix = directory === '.' ? '' : `${directory}/`
        const entries = matches.map((match) => {
          if (match.path === directory) return { ...match, path: '.' }
          if (!match.path.startsWith(prefix))
            throw new Error(
              'Search returned a path outside the selected directory',
            )
          return {
            ...match,
            path: filePath('.', match.path.slice(prefix.length)),
          }
        })
        return boundedRows(entries, full, 'grep')
      },
    ),
    sandbox_snapshot: bind(lifecycleTools.sandbox_snapshot, async () => ({
      id: (await box.snapshot()).id,
    })),
    sandbox_fork: bind(
      lifecycleTools.sandbox_fork,
      async ({ snapshot, key }) => {
        const owned = (await box.snapshots()).find(
          (record) => record.id === snapshot,
        )
        if (!owned) throw new Error('Snapshot does not belong to this sandbox')
        return { id: (await owned.fork({ idempotencyKey: key })).id }
      },
    ),
    sandbox_sleep: bind(lifecycleTools.sandbox_sleep, async () => ({
      id: box.id,
      state: (await box.sleep()).state,
    })),
    sandbox_wake: bind(lifecycleTools.sandbox_wake, async () => ({
      id: box.id,
      state: (await box.wake()).state,
    })),
  } satisfies Record<SandboxToolName, unknown>
  return Object.fromEntries(
    (Object.keys(tools) as (keyof typeof tools)[])
      .filter(selected)
      .map((name) => [name, tools[name]] as const),
  )
}
