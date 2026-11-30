// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Run the real CLI process through an HTTP listener and real Postgres sandbox intents. */

import { describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { HOUR_S, MINUTE_S } from '../../control/src/durations.ts'
import type { NodeClient } from '../../control/src/node-client.ts'
import { createPublicApi } from '../../control/src/public-api.ts'
import { hasDatabase } from '../../control/test/nodes.ts'
import { publicContext } from '../../control/test/public-context.ts'
import nodeProtocol from '../../openapi/node-reads.openapi.json'
import nodeWrites from '../../openapi/node-writes.openapi.json'

describe.skipIf(!hasDatabase)('public CLI', () => {
  test('inspection and deletion do not wake a sleeping sandbox', async () => {
    const ctx = await publicContext()
    let wakes = 0
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        if (new URL(request.url).pathname.endsWith('/wake')) {
          wakes++
          return Response.json(
            { error: { code: 'capacity', message: 'No wake capacity' } },
            { status: StatusCodes.SERVICE_UNAVAILABLE },
          )
        }
        return ctx.app.fetch(request)
      },
    })
    try {
      const made = await ctx.request(
        '/sandboxes',
        'POST',
        { image: 'alpine:3.22' },
        'sleeping-cli',
      )
      const { id } = (await made.json()) as { id: string }
      await ctx.boxes.sleep(id, 'default')
      for (const verb of ['get', 'rm']) {
        const child = Bun.spawn(
          ['bun', 'cli/src/main.ts', 'sandbox', verb, id],
          {
            env: {
              ...process.env,
              HERMITBOX_API_URL: server.url.toString(),
              HERMITBOX_API_KEY: ctx.credential.key,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        )
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        expect({ verb, code, stderr }).toEqual({ verb, code: 0, stderr: '' })
        if (verb === 'get') expect(JSON.parse(stdout).state).toBe('sleeping')
      }
      expect(wakes).toBe(0)
      expect(await ctx.boxes.list('default')).toHaveLength(0)
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
  test('logs of a sleeping sandbox come from its stored log without waking it', async () => {
    const ctx = await publicContext()
    const asked: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        asked.push(new URL(request.url).pathname)
        return ctx.app.fetch(request)
      },
    })
    try {
      const made = await ctx.request(
        '/sandboxes',
        'POST',
        { image: 'alpine:3.22' },
        'sleeping-logs',
      )
      const { id } = (await made.json()) as { id: string }
      await ctx.boxes.sleep(id, 'default')
      const at = Date.parse('2026-11-30T00:00:00Z')
      const read: string[] = []
      const transfer = ctx.nodes.transfer.bind(ctx.nodes)
      ctx.nodes.transfer = async (node, method, path, options) => {
        const url = new URL(path, 'https://node.test')
        if (method !== 'GET' || !url.pathname.endsWith('/files/content'))
          return transfer(node, method, path, options)
        read.push(url.searchParams.get('path') ?? '')
        return new Response(
          `${JSON.stringify({
            process: 'entry',
            at,
            stream: 'stdout',
            bytes: Buffer.from('kept\n').toString('base64'),
          })}\n`,
        )
      }
      const child = Bun.spawn(
        ['bun', 'cli/src/main.ts', 'sandbox', 'logs', id],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: server.url.toString(),
            HERMITBOX_API_KEY: ctx.credential.key,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      expect(JSON.parse(stdout)).toEqual({
        process: 'entry',
        ts: new Date(at).toISOString(),
        stream: 'stdout',
        line: 'kept',
      })
      expect(read).toEqual([nodeWrites['x-hermitbox-agent'].logPath])
      expect(asked.filter((path) => /\/(wake|token)$/.test(path))).toEqual([])
      expect(ctx.peers.get(id)?.calls ?? []).toEqual([])
      expect((await ctx.boxes.record(id, 'default')).state).toBe('sleeping')
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
  test("a stopped sandbox's stored log is read as the agent reads it: bounded, chunks only", async () => {
    const ctx = await publicContext()
    try {
      const made = await ctx.request(
        '/sandboxes',
        'POST',
        { image: 'alpine:3.22', start: false },
        'stopped-logs',
      )
      const { id } = (await made.json()) as { id: string }
      const limit = nodeWrites['x-hermitbox-agent'].captureBytes
      const line = (index: number) =>
        JSON.stringify({
          process: 'entry',
          at: index,
          stream: 'stdout',
          bytes: Buffer.from(`${String(index).padStart(900, '0')}\n`).toString(
            'base64',
          ),
        })
      const count = Math.ceil((2 * limit) / (line(0).length + 1))
      const stored = [
        'not a chunk',
        ...Array.from({ length: count }, (_, index) => line(index)),
      ].join('\n')
      const transfer = ctx.nodes.transfer.bind(ctx.nodes)
      ctx.nodes.transfer = async (node, method, path, options) =>
        method === 'GET' && path.includes('/files/content')
          ? new Response(`${stored}\n`)
          : transfer(node, method, path, options)
      const response = await ctx.request(`/sandboxes/${id}/logs`)
      const records = (await response.text())
        .trim()
        .split('\n')
        .map((text) => JSON.parse(text) as { line?: string })
      expect(
        records.filter((record) => typeof record.line !== 'string'),
      ).toEqual([])
      expect(records.length).toBeLessThan(count)
      expect(records.length).toBeGreaterThan(0)
      expect(records.at(-1)?.line).toBe(String(count - 1).padStart(900, '0'))
    } finally {
      await ctx.close()
    }
  })
  test('find on a sleeping sandbox wakes it before asking its agent', async () => {
    const ctx = await publicContext()
    const asked: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        asked.push(new URL(request.url).pathname)
        return ctx.app.fetch(request)
      },
    })
    try {
      const made = await ctx.request(
        '/sandboxes',
        'POST',
        { image: 'alpine:3.22' },
        'sleeping-find',
      )
      const { id } = (await made.json()) as { id: string }
      await ctx.boxes.sleep(id, 'default')
      const child = Bun.spawn(
        ['bun', 'cli/src/main.ts', 'sandbox', 'find', id, '**/*'],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: server.url.toString(),
            HERMITBOX_API_KEY: ctx.credential.key,
          },
          stdout: 'ignore',
          stderr: 'ignore',
        },
      )
      await child.exited
      const wake = asked.indexOf(`/v1/sandboxes/${id}/wake`)
      expect(wake).toBeGreaterThanOrEqual(0)
      expect(asked.indexOf(`/v1/sandboxes/${id}/token`)).toBeGreaterThan(wake)
      // The fixture agent answers health, which find asks first, and no search.
      expect(ctx.peers.get(id)?.calls).toContain('GET /_hermitbox/health')
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
  test('create and exec accept duration strings', async () => {
    const ctx = await publicContext()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: ctx.app.fetch,
    })
    const invoke = async (args: string[]) => {
      const child = Bun.spawn(['bun', 'cli/src/main.ts', 'sandbox', ...args], {
        env: {
          ...process.env,
          HERMITBOX_API_URL: server.url.toString(),
          HERMITBOX_API_KEY: ctx.credential.key,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      return stdout
    }
    try {
      const { id } = JSON.parse(
        await invoke([
          'create',
          '--image',
          'alpine:3.22',
          '--idle',
          '5m',
          '--ttl',
          '2h',
        ]),
      ) as { id: string }
      const row = await ctx.boxes.record(id, 'default')
      expect(row.spec).toMatchObject({ idle: 5 * MINUTE_S, ttl: 2 * HOUR_S })
      const peer = ctx.peers.get(id)
      if (!peer) throw new Error('Missing agent peer')
      peer.output.unshift({
        type: 'output',
        stream: 'stdout',
        bytes: Buffer.from('hello\n').toString('base64'),
      })
      expect(
        await invoke(['exec', id, '--timeout', '30s', '--', 'echo', 'hello']),
      ).toBe('hello\n')
      expect(peer.requests.at(-1)?.body).toMatchObject({
        timeout:
          nodeProtocol.components.schemas.ExecRequest.properties.timeoutSeconds
            .default,
      })
      const snapshot = JSON.parse(await invoke(['snapshot', id])) as {
        id: string
      }
      expect(snapshot.id).toBeString()
      const fork = JSON.parse(await invoke(['fork', snapshot.id])) as {
        id: string
      }
      expect(fork.id).toBeString()
      await invoke(['rm', fork.id])
      await invoke(['rm', id])
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
  test('records print bare, lists as arrays, and a second rm succeeds', async () => {
    const ctx = await publicContext()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: ctx.app.fetch,
    })
    const invoke = async (args: string[]) => {
      const child = Bun.spawn(['bun', 'cli/src/main.ts', 'sandbox', ...args], {
        env: {
          ...process.env,
          HERMITBOX_API_URL: server.url.toString(),
          HERMITBOX_API_KEY: ctx.credential.key,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ args, code, stderr }).toEqual({ args, code: 0, stderr: '' })
      return JSON.parse(stdout)
    }
    try {
      const made = await invoke(['create', '--image', 'alpine:3.22'])
      const id = made.id as string
      for (const verb of ['get', 'sleep', 'wake', 'stop', 'start'])
        expect(await invoke([verb, id])).toMatchObject({ id })
      const listed = await invoke(['ls'])
      expect(Array.isArray(listed)).toBe(true)
      expect(listed).toEqual([expect.objectContaining({ id })])
      expect(Array.isArray(await invoke(['endpoints', id]))).toBe(true)
      expect(await invoke(['rm', id])).toEqual({ existed: true })
      expect(await invoke(['rm', id])).toEqual({ existed: false })
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
  test('run prints output, returns command status and deletes its sandbox', async () => {
    const ctx = await publicContext()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: ctx.app.fetch,
    })
    try {
      ctx.nodes.once(/^PUT /, async (answer) => {
        const response = answer()
        const peer = [...ctx.peers.values()].at(-1)
        if (!peer) throw new Error('Missing agent peer')
        peer.output.unshift({
          type: 'output',
          stream: 'stdout',
          bytes: Buffer.from('hello\n').toString('base64'),
        })
        peer.result.code = 7
        return response
      })
      const child = Bun.spawn(
        [
          'bun',
          'cli/src/main.ts',
          'run',
          '--image',
          'alpine:3.22',
          '--',
          'echo',
          '--version',
        ],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: server.url.toString(),
            HERMITBOX_API_KEY: ctx.credential.key,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      expect(await new Response(child.stdout).text()).toBe('hello\n')
      expect(await new Response(child.stderr).text()).toBe('')
      expect(await child.exited).toBe(7)
      expect(await ctx.boxes.list('default')).toHaveLength(0)
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
  test('process image refusal retains the field problem in CLI stderr', async () => {
    const ctx = await publicContext()
    const api = createPublicApi({
      db: ctx.db,
      boxes: ctx.boxes,
      nodes: ctx.nodes as unknown as NodeClient,
      domain: 'sandboxes.test',
      defaultIsolation: 'process',
    })
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: api.app.fetch,
    })
    try {
      const child = Bun.spawn(
        [
          'bun',
          'cli/src/main.ts',
          'run',
          '--image',
          'alpine:3.22',
          '--',
          'echo',
          'hello',
        ],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: server.url.toString(),
            HERMITBOX_API_KEY: ctx.credential.key,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code).toBe(1)
      expect(stdout).toBe('')
      expect(stderr).toContain(nodeWrites['x-hermitbox-process'].imageProblem)
      expect(stderr).toContain('"field":"image"')
      expect(await ctx.boxes.list('default')).toHaveLength(0)
    } finally {
      server.stop(true)
      await ctx.close()
    }
  })
})
