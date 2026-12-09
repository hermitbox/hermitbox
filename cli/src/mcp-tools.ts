// SPDX-License-Identifier: AGPL-3.0-only
/** Optional MCP tools and resources over the public SDK. This adapter owns no placement,
 * credentials, filesystem access or retry loop; project admission stays in the public API. */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { Hermitbox } from 'hermitbox'
import { z } from 'zod/v3'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { lifecycleTools } from '../../sdk/typescript/src/ai-catalog.ts'
import { fileTools, readFileText } from '../../sdk/typescript/src/ai-files.ts'
import { processTools } from '../../sdk/typescript/src/ai-process.ts'
import { SDK_DEFAULTS } from '../../sdk/typescript/src/generated/defaults.ts'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'

const id = z.string().min(1).max(128)
const FILE_BYTES = SDK_DEFAULTS.captureBytes
const command = z.union([
  z.string().min(1).max(FILE_BYTES),
  processTools.sandbox_run.inputSchema.command,
])
const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value ?? null) }],
})
async function answer(operation: () => Promise<unknown>) {
  try {
    return text(await operation())
  } catch (error) {
    return {
      ...text({
        error: error instanceof Error ? error.message : 'Operation failed',
      }),
      isError: true,
    }
  }
}
async function read(client: Hermitbox, sandbox: string, file: string) {
  const result = await readFileText(
    await client.sandbox(sandbox, { wake: false }),
    file,
    FILE_BYTES,
  )
  if (result.truncated)
    throw new Error(
      'MCP file reads are limited to 1 MiB; use the SDK for streaming',
    )
  return result.text
}
/**
 * `localUser`: the server runs as the CLI user's own process (stdio), so it may also use what
 * that user alone holds, the linked Cloudflare account's databases. A server any key holder can
 * reach (HTTP) gets only the project's tools, through the public API's own authority.
 * `instructions`: what the client is told when it connects, such as which sandbox is its own.
 */
export function mcpServer(
  client: Hermitbox,
  options: { localUser?: boolean; instructions?: string } = {},
) {
  const server = new Server(
    { name: 'hermitbox', version: HERMITBOX_VERSION },
    {
      capabilities: { tools: {}, resources: {} },
      ...(options.instructions ? { instructions: options.instructions } : {}),
    },
  )
  const tools = new Map<
    string,
    {
      description: string
      schema: z.AnyZodObject
      call: (args: unknown) => ReturnType<typeof answer>
    }
  >()
  function registerTool<T extends z.ZodRawShape>(
    name: string,
    options: { description: string; inputSchema: T },
    handler: (args: z.infer<z.ZodObject<T>>) => ReturnType<typeof answer>,
  ) {
    const schema = z.object(options.inputSchema).strict()
    tools.set(name, {
      description: options.description,
      schema,
      call: (args) => handler(schema.parse(args)),
    })
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools].map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: {
        ...zodToJsonSchema(tool.schema, {
          target: 'jsonSchema7',
          $refStrategy: 'none',
        }),
        type: 'object' as const,
      },
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.get(request.params.name)
    if (!tool) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool')
    try {
      return await tool.call(request.params.arguments ?? {})
    } catch (error) {
      return {
        ...text({
          error:
            error instanceof z.ZodError
              ? 'Invalid tool arguments'
              : 'Tool failed',
        }),
        isError: true,
      }
    }
  })
  registerTool(
    'sandbox_create',
    {
      description:
        'Create a sandbox from an image, template or the process userland',
      inputSchema: {
        image: z.string().optional(),
        template: z.string().optional(),
        units: z.number().int().positive().optional(),
        key: z.string().optional(),
      },
    },
    ({ key, ...options }) =>
      answer(async () => client.sandbox({ ...options, idempotencyKey: key })),
  )
  registerTool(
    'sandbox_list',
    { description: 'List sandboxes in this project', inputSchema: {} },
    () => answer(async () => ({ sandboxes: await client.sandboxes() })),
  )
  registerTool(
    'sandbox_get',
    { description: 'Read sandbox state', inputSchema: { id } },
    ({ id }) => answer(() => client.sandbox(id, { wake: false })),
  )
  registerTool(
    'sandbox_delete',
    {
      description: 'Permanently delete a sandbox and its data',
      inputSchema: { id },
    },
    ({ id }) =>
      answer(() =>
        (async () => (await client.sandbox(id, { wake: false })).delete())(),
      ),
  )
  const run = {
    id,
    command,
    timeout: z.number().int().positive().optional(),
    key: z.string().optional(),
  }
  registerTool(
    'sandbox_run',
    { description: processTools.sandbox_run.description, inputSchema: run },
    ({ id, command, timeout, key }) =>
      answer(async () =>
        (await client.sandbox(id)).run(command, {
          timeout,
          idempotencyKey: key,
        }),
      ),
  )
  registerTool(
    'sandbox_start',
    { description: processTools.sandbox_start.description, inputSchema: run },
    ({ id, command, timeout, key }) =>
      answer(
        async () =>
          (
            await (
              await client.sandbox(id)
            ).spawn(command, { timeout, idempotencyKey: key })
          ).view,
      ),
  )
  registerTool(
    'sandbox_read',
    {
      description: fileTools.sandbox_read.description,
      inputSchema: { id, ...fileTools.sandbox_read.inputSchema },
    },
    ({ id, path }) =>
      answer(async () => ({ text: await read(client, id, path) })),
  )
  registerTool(
    'sandbox_write',
    {
      description: fileTools.sandbox_write.description,
      inputSchema: { id, ...fileTools.sandbox_write.inputSchema },
    },
    ({ id, path, text }) =>
      answer(async () =>
        (await client.sandbox(id, { wake: false })).write(path, text),
      ),
  )
  registerTool(
    'sandbox_list_files',
    {
      description: fileTools.sandbox_list_files.description,
      inputSchema: { id, ...fileTools.sandbox_list_files.inputSchema },
    },
    ({ id, path }) =>
      answer(async () =>
        (await client.sandbox(id, { wake: false })).files.list(path),
      ),
  )
  registerTool(
    'sandbox_search',
    {
      description: fileTools.sandbox_search.description,
      inputSchema: { id, ...fileTools.sandbox_search.inputSchema },
    },
    // Search runs in the sandbox's agent, so a sleeping sandbox is woken first.
    ({ id, path, pattern }) =>
      answer(async () =>
        (await client.sandbox(id)).files.grep(pattern, {
          paths: [path],
        }),
      ),
  )
  registerTool(
    'sandbox_snapshot',
    {
      description: lifecycleTools.sandbox_snapshot.description,
      inputSchema: { id },
    },
    ({ id }) =>
      answer(() =>
        (async () => (await client.sandbox(id, { wake: false })).snapshot())(),
      ),
  )
  registerTool(
    'sandbox_fork',
    lifecycleTools.sandbox_fork,
    ({ snapshot, key }) =>
      answer(() =>
        client.sandbox({
          snapshot,
          idempotencyKey: key ?? crypto.randomUUID(),
        }),
      ),
  )
  for (const action of ['sleep', 'wake'] as const)
    registerTool(
      `sandbox_${action}`,
      {
        description: lifecycleTools[`sandbox_${action}`].description,
        inputSchema: { id },
      },
      ({ id }) =>
        answer(() =>
          (async () => ({
            sandbox: await (await client.sandbox(id, { wake: false }))[
              action
            ](),
          }))(),
        ),
    )
  registerTool(
    'sandbox_expose',
    {
      description: processTools.sandbox_expose.description,
      inputSchema: { id, ...processTools.sandbox_expose.inputSchema },
    },
    ({ id, port }) =>
      answer(async () => (await client.sandbox(id)).expose(port)),
  )
  registerTool(
    'sandbox_browser',
    {
      description:
        'Open the sandbox headless browser and return its expiring CDP URL and engine. Chromium is the default; lightpanda serves CDP without rendering pixels; kitesurf renders on workerd without a screencast',
      inputSchema: {
        id,
        engine: z.enum(TOOL_DEFAULTS.browserEngines).optional(),
      },
    },
    ({ id, engine }) =>
      answer(async () =>
        (await client.sandbox(id)).browser(engine ? { engine } : {}),
      ),
  )
  // Databases in the user's own Cloudflare account, through the link `hermitbox db link
  // cloudflare` made: the user's own authority, so only on a server that runs as that user.
  // Linking takes a Cloudflare token, so it stays a command a person runs: no tool takes one.
  if (options.localUser) {
    const database = z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,62}$/)
      .describe(
        'A database name: a lowercase letter, then letters, digits or dashes',
      )
    const cloud = async (verb: string, args: string[]) =>
      (await (await import('./db-cloud-verbs.ts')).cloudVerb(verb, args)) ?? {
        done: true,
      }
    registerTool(
      'cloud_database_list',
      {
        description:
          'List the Postgres databases in the linked Cloudflare account (hermitbox db link cloudflare)',
        inputSchema: {},
      },
      () => answer(() => cloud('ls', [])),
    )
    registerTool(
      'cloud_database_create',
      {
        description:
          'Make an empty development Postgres database (one backend, 128 MB) in the linked Cloudflare account; `hermitbox db bridge <name>` serves it on 127.0.0.1',
        inputSchema: { name: database },
      },
      ({ name }) => answer(() => cloud('create', [name])),
    )
    registerTool(
      'cloud_database_fork',
      {
        description:
          'Copy a database in the linked Cloudflare account into a new one',
        inputSchema: { from: database, to: database },
      },
      ({ from, to }) => answer(() => cloud('fork', [from, to])),
    )
    registerTool(
      'cloud_database_sleep',
      {
        description:
          "Close a Cloudflare database's connections and free its memory; the next connection wakes it",
        inputSchema: { name: database },
      },
      ({ name }) => answer(() => cloud('sleep', [name])),
    )
    registerTool(
      'cloud_database_delete',
      {
        description:
          'Permanently delete a database and its data from the linked Cloudflare account',
        inputSchema: { name: database },
      },
      ({ name }) => answer(() => cloud('rm', [name])),
    )
  }
  registerTool(
    'project_usage',
    { description: 'Read this project’s usage and limits', inputSchema: {} },
    () => answer(() => client.project()),
  )
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: ['state', 'logs'].map((kind) => ({
      name: `sandbox_${kind}`,
      uriTemplate: `hermitbox://sandboxes/{id}/${kind}`,
      mimeType: 'application/json',
    })),
  }))
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: (await client.sandboxes()).flatMap((box) =>
      ['state', 'logs'].map((kind) => ({
        name: `${box.id} ${kind}`,
        uri: `hermitbox://sandboxes/${box.id}/${kind}`,
        mimeType: 'application/json',
      })),
    ),
  }))
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const url = new URL(request.params.uri),
      match = /^\/([^/]+)\/(state|logs)$/.exec(url.pathname)
    if (url.protocol !== 'hermitbox:' || url.hostname !== 'sandboxes' || !match)
      throw new McpError(ErrorCode.InvalidParams, 'Unknown resource')
    const sandbox = match[1] as string
    return {
      contents: [
        {
          uri: url.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            match[2] === 'state'
              ? await client.sandbox(sandbox, { wake: false })
              : await Array.fromAsync(
                  (await client.sandbox(sandbox, { wake: false })).logs({
                    follow: false,
                    tail: 200,
                  }),
                ),
          ),
        },
      ],
    }
  })
  return server
}
