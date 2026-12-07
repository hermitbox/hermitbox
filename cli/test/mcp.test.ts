// SPDX-License-Identifier: AGPL-3.0-only
/** The reference MCP client exercises both CLI transports against a real control database.
 * Container execution and the sandbox-local MCP endpoint are mandatory CI acceptance cases. */
import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Hermitbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { THRESHOLDS } from '../../control/src/health.ts'
import { publicContext } from '../../control/test/public-context.ts'
import { mcpHttp } from '../src/mcp.ts'
import { mcpServer } from '../src/mcp-tools.ts'

test('reference MCP clients use CLI HTTP and stdio with project authority', async () => {
  const c = await publicContext()
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      await c.report()
      return c.app.fetch(request)
    },
  })
  const sdk = new Hermitbox({ url: api.url.toString(), key: c.credential.key })
  const http = mcpHttp(sdk, 0, c.credential.key)
  try {
    const url = new URL('/mcp', http.url)
    expect((await fetch(url)).status).toBe(StatusCodes.UNAUTHORIZED)
    expect(
      (
        await fetch(url, {
          headers: {
            authorization: `Bearer ${c.credential.key}`,
            origin: 'https://other.test',
          },
        })
      ).status,
    ).toBe(StatusCodes.FORBIDDEN)
    const transports = [
      new StreamableHTTPClientTransport(url, {
        requestInit: {
          headers: { authorization: `Bearer ${c.credential.key}` },
        },
      }),
      new StdioClientTransport({
        command: process.execPath,
        args: ['cli/src/main.ts', 'mcp'],
        env: {
          HERMITBOX_API_URL: api.url.toString(),
          HERMITBOX_API_KEY: c.credential.key,
        },
        stderr: 'pipe',
      }),
    ]
    for (const transport of transports) {
      await c.db.execute(`UPDATE fleet_nodes SET last_heartbeat_at =
        now() - make_interval(secs => ${2 * THRESHOLDS.unavailableSeconds})`)
      const client = new Client({
        name: 'hermitbox-reference-acceptance',
        version: '1.0.0',
      })
      try {
        await client.connect(transport)
        const tools = await client.listTools()
        expect(tools.tools.map((tool) => tool.name)).toContain('project_usage')
        expect(tools.tools.map((tool) => tool.name)).toContain('sandbox_search')
        const browser = tools.tools.find(
          (tool) => tool.name === 'sandbox_browser',
        )
        expect(browser?.inputSchema.properties?.engine).toMatchObject({
          enum: ['chromium', 'lightpanda', 'kitesurf'],
        })
        // stdio runs as the CLI user, so it also has the five cloud database tools; HTTP, which
        // any holder of the project key reaches, does not.
        const local = transport instanceof StdioClientTransport
        expect(tools.tools).toHaveLength(local ? 22 : 17)
        expect(
          tools.tools.some((tool) => tool.name.startsWith('cloud_database_')),
        ).toBe(local)
        const created = await client.callTool({
          name: 'sandbox_create',
          arguments: { image: 'alpine:3.22' },
        })
        expect(created.isError, JSON.stringify(created)).not.toBe(true)
        const content = created.content as { type: string; text: string }[]
        const box = JSON.parse(content[0]?.text ?? '{}') as { id: string }
        expect(box.id).toBeString()
        const resource = await client.readResource({
          uri: `hermitbox://sandboxes/${box.id}/state`,
        })
        const first = resource.contents[0]
        if (!first || !('text' in first))
          throw new Error('State resource omitted text')
        expect(JSON.parse(first.text).id).toBe(box.id)
        const snapshot = await client.callTool({
          name: 'sandbox_snapshot',
          arguments: { id: box.id },
        })
        expect(snapshot.isError).not.toBe(true)
        const snapshotContent = snapshot.content as {
          type: string
          text: string
        }[]
        const saved = JSON.parse(snapshotContent[0]?.text ?? '{}') as {
          id: string
        }
        expect(saved.id).toBeString()
        const fork = await client.callTool({
          name: 'sandbox_fork',
          arguments: { snapshot: saved.id },
        })
        expect(fork.isError).not.toBe(true)
        const forkContent = fork.content as { type: string; text: string }[]
        const child = JSON.parse(forkContent[0]?.text ?? '{}') as { id: string }
        expect(child.id).toBeString()
        expect(
          (
            await client.callTool({
              name: 'sandbox_delete',
              arguments: { id: child.id },
            })
          ).isError,
        ).not.toBe(true)
        expect(
          (
            await client.callTool({
              name: 'sandbox_delete',
              arguments: { id: box.id },
            })
          ).isError,
        ).not.toBe(true)
      } finally {
        await client.close()
      }
    }
  } finally {
    http.stop(true)
    api.stop(true)
    await c.close()
  }
})

test('cloud database tools refuse with the link command when no account is linked, and none takes a token', async () => {
  // userPaths keeps the config below home, so the empty config is there too.
  const config = mkdtempSync(join(realpathSync(homedir()), '.hb-mcp-'))
  const before = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = config
  const [near, far] = InMemoryTransport.createLinkedPair()
  const server = mcpServer(
    new Hermitbox({ url: 'http://127.0.0.1:1', key: 'k' }),
    { localUser: true },
  )
  const client = new Client({ name: 'test', version: '1.0.0' })
  try {
    await server.connect(far)
    await client.connect(near)
    const tools = (await client.listTools()).tools.filter((tool) =>
      tool.name.startsWith('cloud_database_'),
    )
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'cloud_database_create',
      'cloud_database_delete',
      'cloud_database_fork',
      'cloud_database_list',
      'cloud_database_sleep',
    ])
    for (const tool of tools)
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain(
        'token',
      )
    const listed = await client.callTool({
      name: 'cloud_database_list',
      arguments: {},
    })
    expect(listed.isError).toBe(true)
    expect(JSON.stringify(listed.content)).toContain(
      'hermitbox db link cloudflare',
    )
  } finally {
    await client.close()
    process.env.XDG_CONFIG_HOME = before
    if (before === undefined) delete process.env.XDG_CONFIG_HOME
    rmSync(config, { recursive: true, force: true })
  }
})

test("a server that is not the local user's has no cloud database tools", async () => {
  const [near, far] = InMemoryTransport.createLinkedPair()
  const server = mcpServer(
    new Hermitbox({ url: 'http://127.0.0.1:1', key: 'k' }),
  )
  const client = new Client({ name: 'test', version: '1.0.0' })
  try {
    await server.connect(far)
    await client.connect(near)
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    expect(names).toContain('project_usage')
    expect(names.filter((name) => name.startsWith('cloud_database_'))).toEqual(
      [],
    )
  } finally {
    await client.close()
  }
})
