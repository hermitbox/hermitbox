// SPDX-License-Identifier: AGPL-3.0-only
/** Reference MCP clients exercise real container commands and files through the CLI transports
 * and the sandbox's authenticated URL. These acceptance cases require CI's real deployment. */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { StatusCodes } from 'http-status-codes'
import { agentDeployment } from '../../control/e2e/agent-context.ts'
import { ready } from '../../control/e2e/deployment.ts'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { writeClientConfig } from '../src/client-config.ts'

function value(input: unknown) {
  const answer = CallToolResultSchema.parse(input)
  if (answer.isError)
    throw new Error(`MCP tool refused: ${JSON.stringify(answer.content)}`)
  expect(answer.isError).not.toBe(true)
  const text = answer.content.find((part) => part.type === 'text')
  if (text?.type !== 'text') throw new Error('MCP result omitted text')
  return JSON.parse(text.text)
}

async function startCliHttp(
  command: string,
  baseArgs: string[],
  env: Record<string, string>,
) {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(),
  })
  const port = probe.port
  probe.stop(true)
  const child = Bun.spawn(
    [command, ...baseArgs, 'mcp', '--http', String(port)],
    {
      env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )
  const url = new URL(`http://127.0.0.1:${port}/mcp`)
  const reader = child.stderr.getReader()
  const decoder = new TextDecoder()
  let output = ''
  const deadline = Date.now() + 30 * SECOND_MS
  try {
    while (!output.includes(url.href)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0)
        throw new Error(
          `CLI mcp --http did not listen on ${url.href}: ${output}`,
        )
      const part = await Promise.race([
        reader.read(),
        Bun.sleep(remaining).then(() => ({
          done: false as const,
          value: undefined,
        })),
      ])
      if (part.value) output += decoder.decode(part.value, { stream: true })
      if (part.done)
        throw new Error(
          `CLI mcp --http exited before listening on ${url.href}: ${output}`,
        )
    }
  } catch (error) {
    child.kill()
    await child.exited
    throw error
  } finally {
    reader.releaseLock()
  }
  return {
    url,
    stop: async () => {
      child.kill()
      await child.exited
    },
  }
}

test(
  'reference MCP clients create, execute and read through both CLI transports',
  async () => {
    if (!ready)
      throw new Error('MCP acceptance requires the real CI deployment')
    const c = await agentDeployment()
    const configDir = mkdtempSync(join(tmpdir(), 'hermitbox-mcp-cli-'))
    let http: Awaited<ReturnType<typeof startCliHttp>> | undefined
    try {
      const configPath = join(configDir, 'client.json')
      writeClientConfig(
        {
          url: c.d.control.apiUrl.replace(/\/$/, ''),
          key: c.d.credential.key,
        },
        configPath,
      )
      const command = process.env.HERMITBOX_MCP_CLI ?? process.execPath
      const baseArgs = process.env.HERMITBOX_MCP_CLI ? [] : ['cli/src/main.ts']
      // Exercise the installed client.json credential path without API env overrides.
      const cliEnv = Object.fromEntries(
        Object.entries(c.d.env).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === 'string' &&
            entry[0] !== 'HERMITBOX_API_URL' &&
            entry[0] !== 'HERMITBOX_API_KEY',
        ),
      )
      cliEnv.HERMITBOX_CONFIG = configPath
      http = await startCliHttp(command, baseArgs, cliEnv)
      expect(
        (
          await fetch(http.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(StatusCodes.UNAUTHORIZED)
      for (const transport of [
        new StdioClientTransport({
          command,
          args: [...baseArgs, 'mcp'],
          env: cliEnv,
          stderr: 'inherit',
        }),
        new StreamableHTTPClientTransport(http.url, {
          requestInit: {
            headers: { authorization: `Bearer ${c.d.credential.key}` },
          },
        }),
      ]) {
        const client = new Client({ name: 'hermitbox-ci', version: '1.0.0' })
        let id: string | undefined
        try {
          await client.connect(transport)
          const made = value(
            await client.callTool({
              name: 'sandbox_create',
              arguments: { image: 'alpine:hermitbox-tls' },
            }),
          )
          id = made.id
          const run = value(
            await client.callTool({
              name: 'sandbox_run',
              arguments: {
                id,
                command: 'printf reference > /data/mcp-file; printf mcp-ready',
              },
            }),
          )
          expect(run.code).toBe(0)
          expect(run.stdout).toBe('mcp-ready')
          expect(
            value(
              await client.callTool({
                name: 'sandbox_read',
                arguments: { id, path: 'mcp-file' },
              }),
            ).text,
          ).toBe('reference')
          value(
            await client.callTool({
              name: 'sandbox_write',
              arguments: { id, path: 'written', text: 'saved' },
            }),
          )
          expect(
            value(
              await client.callTool({
                name: 'sandbox_list_files',
                arguments: { id, path: '.' },
              }),
            ).some((file: { name: string }) => file.name === 'written'),
          ).toBe(true)
          const state = await client.readResource({
            uri: `hermitbox://sandboxes/${id}/state`,
          })
          const first = state.contents[0]
          if (!first || !('text' in first))
            throw new Error('State resource omitted text')
          expect(JSON.parse(first.text).id).toBe(id)
          await client.readResource({ uri: `hermitbox://sandboxes/${id}/logs` })
          value(
            await client.callTool({ name: 'sandbox_sleep', arguments: { id } }),
          )
          value(
            await client.callTool({ name: 'sandbox_wake', arguments: { id } }),
          )
          const snapshot = value(
            await client.callTool({
              name: 'sandbox_snapshot',
              arguments: { id },
            }),
          )
          const twin = value(
            await client.callTool({
              name: 'sandbox_fork',
              arguments: { snapshot: snapshot.id },
            }),
          )
          value(
            await client.callTool({
              name: 'sandbox_delete',
              arguments: { id: twin.id },
            }),
          )
          await (
            await (
              await c.sdk.sandbox(id as string, { wake: false })
            ).snapshots()
          )
            .find((s) => s.id === snapshot.id)
            ?.delete()
          expect(
            value(
              await client.callTool({ name: 'project_usage', arguments: {} }),
            ).usage,
          ).toBeDefined()
        } finally {
          if (id) await (await c.sdk.sandbox(id, { wake: false })).delete()
          await client.close()
        }
      }
    } finally {
      await http?.stop()
      rmSync(configDir, { recursive: true, force: true })
      await c.close()
    }
  },
  4 * MINUTE_MS,
)

test(
  'a sandbox MCP URL runs commands and keeps file and sandbox authority',
  async () => {
    if (!ready)
      throw new Error('Sandbox MCP acceptance requires the real CI deployment')
    const c = await agentDeployment(),
      box = await c.sdk.sandbox({ image: 'alpine:hermitbox-tls' })
    const client = new Client({
      name: 'hermitbox-sandbox-ci',
      version: '1.0.0',
    })
    try {
      await c.route(box.id)
      const url = new URL(await box.mcpUrl())
      const unauthenticated = new URL(url)
      unauthenticated.search = ''
      expect(
        (
          await fetch(unauthenticated, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(StatusCodes.UNAUTHORIZED)
      await client.connect(new StreamableHTTPClientTransport(url))
      expect(
        (await client.listTools()).tools.some((tool) => tool.name === 'run'),
      ).toBe(true)
      expect(
        value(
          await client.callTool({
            name: 'run',
            arguments: { command: 'printf sandbox-mcp' },
          }),
        ).stdout,
      ).toBe('sandbox-mcp')
      value(
        await client.callTool({
          name: 'write',
          arguments: { path: 'mcp.txt', text: 'local' },
        }),
      )
      expect(
        value(
          await client.callTool({
            name: 'read',
            arguments: { path: 'mcp.txt' },
          }),
        ).text,
      ).toBe('local')
      expect(
        (
          await client.callTool({
            name: 'read',
            arguments: { path: '../outside' },
          })
        ).isError,
      ).toBe(true)
      const started = value(
        await client.callTool({
          name: 'start',
          arguments: { command: 'sleep 60' },
        }),
      )
      value(
        await client.callTool({
          name: 'process_signal',
          arguments: { id: started.id, signal: 'TERM' },
        }),
      )
      expect(
        value(
          await client.callTool({
            name: 'process_wait',
            arguments: { id: started.id },
          }),
        ).code,
      ).not.toBe(0)
      await client.readResource({ uri: 'hermitbox://sandbox/state' })
      await client.readResource({ uri: 'hermitbox://sandbox/logs' })
    } finally {
      await client.close()
      await box.delete()
      await c.close()
    }
  },
  2 * MINUTE_MS,
)
