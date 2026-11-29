// SPDX-License-Identifier: Apache-2.0
/** A scripted Claude tool request through the Agent SDK's own in-process MCP server. */
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { projectReader } from '../../../examples/ai-claude/read-project.ts'
import { readableBox } from './ai-box.ts'

const adapter = 'hermitbox/ai/claude'
test('Claude Agent SDK serves the selected tool in-process with the bound sandbox result', async () => {
  const { box, paths } = await readableBox('Readme ready')
  const { hermitboxTools } = await import(adapter)
  expect(
    hermitboxTools(box, {
      readOnly: true,
      allow: ['sandbox_read', 'sandbox_write'],
    }).map((tool: { name: string }) => tool.name),
  ).toEqual(['sandbox_read'])
  const options = projectReader(box)
  expect(options.tools).toEqual([])
  expect(options.allowedTools).toEqual(['mcp__hermitbox__sandbox_read'])
  const server = options.mcpServers.hermitbox
  const client = new Client({ name: 'scripted-model', version: '1' })
  const [model, backend] = InMemoryTransport.createLinkedPair()
  try {
    await server.instance.connect(backend)
    await client.connect(model)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'sandbox_read',
    ])
    const result = await client.callTool({
      name: 'sandbox_read',
      arguments: { path: 'notes.txt' },
    })
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ text: 'Readme ready' }) },
    ])
    expect(paths).toEqual(['project/notes.txt'])
  } finally {
    await client.close()
    await server.instance.close()
  }
})

test('the Claude project example returns its file through the native runner and a scripted model', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermitbox-claude-'))
  try {
    const fixture = fileURLToPath(
      new URL('./fixtures/claude-project.ts', import.meta.url),
    )
    const child = Bun.spawn([process.execPath, fixture], {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TMPDIR: home,
        TMP: home,
        TEMP: home,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        CLAUDE_CONFIG_DIR: home,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        OTEL_SDK_DISABLED: 'true',
        ANTHROPIC_AUTH_TOKEN: 'offline-fixture',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        NO_PROXY: '127.0.0.1',
      },
      signal: AbortSignal.timeout(25_000),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stdout + stderr).toBe(0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)
