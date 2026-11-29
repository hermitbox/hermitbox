// SPDX-License-Identifier: Apache-2.0
/** The public AI adapter is exercised by the framework's own scripted model and the SDK's
 * file transport. No model provider or running sandbox is needed for this contract. */
import { expect, test } from 'bun:test'
import { generateText } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { readProject } from '../../../examples/ai-vercel/read-project.ts'
import { Hermitbox } from '../src/index.ts'

const adapter = 'hermitbox/ai'
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
}

async function readWithModel(path: string, content: string) {
  const reads: string[] = []
  const client = new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/box')
        return Response.json({ id: 'box', state: 'sleeping', endpoints: [] })
      if (url.pathname !== '/v1/sandboxes/box/data/content')
        throw new Error('Unexpected request')
      reads.push(url.searchParams.get('path') ?? '')
      return new Response(content)
    }) as typeof fetch,
  })
  const box = await client.sandbox('box', { wake: false })
  const { hermitboxTools } = await import(adapter)
  const tools = hermitboxTools(box, {
    readOnly: true,
    allow: ['sandbox_read', 'sandbox_write'],
    cwd: 'project',
  })
  expect(Object.keys(tools)).toEqual(['sandbox_read'])
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: [
        {
          type: 'tool-call',
          toolCallId: 'read',
          toolName: 'sandbox_read',
          input: JSON.stringify({ path }),
        },
      ],
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
      warnings: [],
    },
  })
  const result = await generateText({
    model,
    prompt: 'Read the project file.',
    tools,
  })
  expect(result.toolResults).toHaveLength(1)
  return { output: result.toolResults[0]?.output, reads }
}

test('the scripted model reads from its bound sandbox and directory', async () => {
  const { output, reads } = await readWithModel('hello.txt', 'hello')
  expect(output).toEqual({ text: 'hello' })
  expect(reads).toEqual(['project/hello.txt'])
})

test('a path outside the selected directory returns an error without reading', async () => {
  const { output, reads } = await readWithModel('../elsewhere', '')
  expect(output).toMatchObject({ error: expect.any(String) })
  expect(reads).toEqual([])
})

test('a long read indicates truncation and identifies the full file', async () => {
  const content = 'x'.repeat(2 * 1024 * 1024)
  const { output } = await readWithModel('large.txt', content)
  expect(output).toMatchObject({ truncated: true, path: 'project/large.txt' })
  expect(JSON.stringify(output).length).toBeLessThan(content.length)
})

test('the README inspection example feeds a file result back to the scripted model', async () => {
  const box = await new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/example')
        return Response.json({ id: 'example', state: 'sleeping' })
      if (
        url.pathname === '/v1/sandboxes/example/data/content' &&
        url.searchParams.get('path') === 'README.md'
      )
        return new Response('Offline example project')
      throw new Error('Unexpected example request')
    }) as typeof fetch,
  }).sandbox('example', { wake: false })
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [
          {
            type: 'tool-call',
            toolCallId: 'example',
            toolName: 'sandbox_read',
            input: JSON.stringify({ path: 'README.md' }),
          },
        ],
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: 'text', text: 'Summary complete.' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      },
    ],
  })
  const result = await readProject(model, box)
  expect(result.text).toBe('Summary complete.')
  expect(model.doGenerateCalls).toHaveLength(2)
  expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain(
    'Offline example project',
  )
})

test('write, list and search use the bound directory and public SDK routes', async () => {
  const operations: string[] = []
  const box = await new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/example')
        return Response.json({ id: 'example', state: 'running', endpoints: [] })
      if (url.pathname === '/v1/sandboxes/example/token')
        return Response.json({
          token: 'fixture-agent',
          url: 'http://agent.test',
          expiresAt: Number.MAX_SAFE_INTEGER,
        })
      if (url.host !== 'agent.test') throw new Error('Unexpected sandbox')
      if (url.pathname === '/_hermitbox/health')
        return Response.json({ apiVersion: 2 })
      if (
        url.pathname === '/_hermitbox/files/content' &&
        init?.method === 'PUT'
      ) {
        operations.push(
          `write ${url.searchParams.get('path')} ${await new Response(init.body).text()}`,
        )
        return new Response(null)
      }
      if (
        url.pathname === '/_hermitbox/files/content' &&
        init?.method === 'GET'
      ) {
        operations.push(`read ${url.searchParams.get('path')}`)
        return new Response('hello')
      }
      if (url.pathname === '/_hermitbox/files/list') {
        operations.push(`list ${url.searchParams.get('path')}`)
        return Response.json({ files: [{ name: 'hello.ts', kind: 'file' }] })
      }
      if (url.pathname === '/_hermitbox/files/grep') {
        const { paths, pattern } = JSON.parse(String(init?.body))
        operations.push(`search ${JSON.stringify(paths)} ${pattern}`)
        return Response.json({
          matches: [{ path: 'project/hello.ts', line: 2, text: 'hello' }],
        })
      }
      throw new Error('Unexpected file request')
    }) as typeof fetch,
  }).sandbox('example', { wake: false })
  const { hermitboxTools } = await import(adapter)
  const tools = hermitboxTools(box, { cwd: 'project' })
  const calls = [
    ['sandbox_write', { path: 'hello.ts', text: 'hello' }],
    ['sandbox_list_files', {}],
    ['sandbox_search', { pattern: 'hello' }],
  ] as const
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: calls.map(([toolName, args]) => ({
        type: 'tool-call',
        toolCallId: toolName,
        toolName,
        input: JSON.stringify(args),
      })),
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
      warnings: [],
    },
  })
  const result = await generateText({
    model,
    tools,
    prompt: 'Use the project files.',
  })
  expect(result.toolResults.map((result) => result.output)).toEqual([
    { written: true },
    { entries: [{ name: 'hello.ts', kind: 'file' }] },
    { entries: [{ path: 'hello.ts', line: 2, text: 'hello' }] },
  ])
  const search = result.toolResults[2]?.output as {
    entries: { path: string }[]
  }
  const selected = search.entries[0]?.path
  const read = await tools.sandbox_read.execute(
    { path: selected },
    { toolCallId: 'follow-up', messages: [] },
  )
  expect(read).toEqual({ text: 'hello' })
  expect(operations.sort()).toEqual([
    'list project',
    'read project/hello.ts',
    'search ["project"] hello',
    'write project/hello.ts hello',
  ])
})
