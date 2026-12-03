// SPDX-License-Identifier: AGPL-3.0-only
/** Agent authentication precedes wake, port changes reach the public front, and websocket relays retain output. */
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import node from '../../openapi/node-writes.openapi.json'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'
import { Hermitbox } from '../../sdk/typescript/src/index.ts'
import { requestToken, sandboxToken } from '../src/sandbox-token.ts'
import { agentContext } from './agent-context.ts'

function expiredRouteToken(c: ReturnType<typeof agentContext>) {
  const now = Math.floor(Date.now() / SECOND_MS)
  return c.token({ scope: 'routes', issuedAt: now - 1, expiresAt: now })
}

test('invalid, expired, foreign and route-only capabilities cannot wake an agent', async () => {
  const c = agentContext()
  c.table.apply({ routes: [{ ...c.route, state: 'asleep' }] })
  try {
    const now = Math.floor(Date.now() / SECOND_MS)
    for (const token of [
      '',
      c.token({ sandbox: 'other' }),
      c.token({ epoch: 2 }),
      c.token({ expiresAt: now }),
      c.token({ scope: 'routes' }),
    ]) {
      const response = await c.proxy.fetch(
        new Request(`${c.url}/_hermitbox/health`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      )
      expect(response?.status).toBe(StatusCodes.UNAUTHORIZED)
    }
    expect(c.wakes).toBe(0)
    expect(c.calls).toHaveLength(0)
    const response = await c.proxy.fetch(
      new Request(`${c.url}/_hermitbox/health`, {
        headers: { authorization: `Bearer ${c.token()}` },
      }),
    )
    expect(response?.status).toBe(StatusCodes.OK)
    await response?.text()
    expect(c.wakes).toBe(1)
    expect(sandboxToken(c.token(), { ...c.route, epoch: 2 })).toBeUndefined()
    expect(c.table.find(c.route.hostname, 'http', 80)).toBeUndefined()
  } finally {
    c.close()
  }
})

test('a bound file capability reaches its file after wake without an optional route capability', async () => {
  const c = agentContext()
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    delete c.route.agent.routeToken
    const path = 'message'
    const url = `${c.url}/_hermitbox/files/content?path=${path}`
    const put = await fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${c.token()}` },
      body: 'file contents',
    })
    expect(put.status).toBe(StatusCodes.NO_CONTENT)
    c.table.apply({ routes: [{ ...c.route, state: 'asleep' }] })
    const issuedAt = Math.floor(Date.now() / SECOND_MS)
    const credential = c.token({
      scope: 'file',
      issuedAt,
      expiresAt: issuedAt + node['x-hermitbox-agent'].fileTokenLifetimeSeconds,
      file: { method: 'GET', path },
    })
    const files = await fetch(`${url}&token=${credential}`, {
      signal: AbortSignal.timeout(SECOND_MS),
    })
    expect(files.status).toBe(StatusCodes.OK)
    expect(await files.text()).toBe('file contents')
    expect(c.wakes).toBe(1)
    expect(c.calls).toEqual([
      'PUT /_hermitbox/files/content',
      'GET /_hermitbox/files/content',
    ])
  } finally {
    c.close()
  }
})

test('an exposed spare is public and the SDK terminal keeps initial output and stdin', async () => {
  const c = agentContext()
  const client = new Hermitbox({
    url: 'http://control',
    key: 'project-secret',
    fetch: (async (input, init) => {
      if (String(input).endsWith('/token'))
        return Response.json({
          token: c.token(),
          expiresAt: Date.now() / SECOND_MS + 60,
          url: c.url,
          publicKey: c.route.agent?.manifest.publicKey,
          epoch: 1,
        })
      if (String(input).startsWith('http://control/'))
        return Response.json({ id: 'one', state: 'running', endpoints: [] })
      return fetch(input, init)
    }) as typeof fetch,
  })
  try {
    const agent = await client.sandbox('one')
    expect(await agent.expose(3000)).toBe('https://one-3000.sandboxes.test')
    const response = await c.proxy.fetch(
      new Request('http://one-3000.sandboxes.test/'),
    )
    expect(await response?.text()).toBe('exposed-app')
    const alias = await c.proxy.fetch(new Request(`${c.url}/ports/3000/`))
    expect(await alias?.text()).toBe('exposed-app')
    c.hooks.app = () =>
      new Response('worker', { headers: { 'Service-Worker-Allowed': '/' } })
    const ownOrigin = await c.proxy.fetch(
      new Request('http://one-3000.sandboxes.test/assets/sw.js'),
    )
    expect(ownOrigin?.headers.get('service-worker-allowed')).toBe('/')
    const sharedOrigin = await c.proxy.fetch(
      new Request(`${c.url}/ports/3000/assets/sw.js`),
    )
    expect(await sharedOrigin?.text()).toBe('worker')
    expect(sharedOrigin?.headers.get('service-worker-allowed')).toBeNull()
    c.hooks.app = undefined
    const unavailable = await c.proxy.fetch(
      new Request('http://one-3001.sandboxes.test/'),
    )
    expect(unavailable?.status).toBe(StatusCodes.NOT_FOUND)
    const terminal = await agent.terminal({ cols: 120, rows: 40 })
    const output = terminal.stream()
    expect((await output.next()).value?.data).toBe('prompt\n')
    terminal.stdin.write('hello\n')
    expect((await output.next()).value?.data).toBe('hello\n')
    expect(c.frames).toContainEqual({ type: 'resize', cols: 120, rows: 40 })
    terminal.close()
    await output.return(undefined)
  } finally {
    c.close()
  }
})

for (const state of ['missing', 'expired'] as const) {
  test(`signed port changes reach the public front while the route token is ${state}`, async () => {
    const c = agentContext()
    try {
      if (!c.route.agent) throw new Error('Missing fixture agent')
      if (state === 'expired') c.route.agent.routeToken = expiredRouteToken(c)
      else delete c.route.agent.routeToken
      c.table.apply({ routes: [c.route] })
      const port = 3000
      const app = 'http://one-3000.sandboxes.test/'
      const ports = `${c.url}/_hermitbox/ports`
      const headers = {
        authorization: `Bearer ${c.token()}`,
        'content-type': 'application/json',
      }
      expect((await c.proxy.fetch(new Request(app)))?.status).toBe(
        StatusCodes.NOT_FOUND,
      )
      const added = await fetch(ports, {
        method: 'POST',
        headers,
        body: JSON.stringify({ port }),
      })
      expect(added.status).toBe(StatusCodes.OK)
      await added.body?.cancel()
      const exposed = await c.proxy.fetch(new Request(app))
      expect(exposed?.status).toBe(StatusCodes.OK)
      expect(await exposed?.text()).toBe('exposed-app')

      // A public lookup of an unassigned port cannot reuse the mutation's sandbox capability.
      const unassigned = await c.proxy.fetch(
        new Request('http://one-3001.sandboxes.test/'),
      )
      expect(unassigned?.status).toBe(StatusCodes.NOT_FOUND)
      const stillExposed = await c.proxy.fetch(new Request(app))
      expect(stillExposed?.status).toBe(StatusCodes.OK)
      expect(await stillExposed?.text()).toBe('exposed-app')
      expect(c.calls).toEqual([
        'POST /_hermitbox/ports',
        'GET /_hermitbox/ports',
      ])

      const removed = await fetch(`${ports}/${port}`, {
        method: 'DELETE',
        headers,
      })
      expect(removed.status).toBe(StatusCodes.NO_CONTENT)
      expect((await c.proxy.fetch(new Request(app)))?.status).toBe(
        StatusCodes.NOT_FOUND,
      )
      expect(c.calls).toEqual([
        'POST /_hermitbox/ports',
        'GET /_hermitbox/ports',
        'DELETE /_hermitbox/ports/3000',
        'GET /_hermitbox/ports',
      ])
    } finally {
      c.close()
    }
  })
}

for (const tool of ['browser', 'desktop'] as const) {
  test(`${tool} access is ready before the edge receives a route token or port update`, async () => {
    const c = agentContext()
    try {
      if (!c.route.agent) throw new Error('Missing fixture agent')
      delete c.route.agent.routeToken
      c.table.apply({ routes: [c.route] })
      c.hooks.app = (request) => {
        expect(request.headers.has('authorization')).toBe(false)
        return new URL(request.url).searchParams.get('token') ===
          'fixture-access'
          ? new Response('tool available')
          : new Response('tool access required', {
              status: StatusCodes.FORBIDDEN,
            })
      }
      const endpoint = `${c.url}/_hermitbox/${tool}`
      const options = {
        method: 'POST',
        headers: { authorization: `Bearer ${c.token()}` },
      }
      await (await fetch(`${endpoint}/screenshot`, options)).body?.cancel()
      expect(c.calls).toEqual([`POST /_hermitbox/${tool}/screenshot`])

      if (tool === 'desktop') {
        c.route.agent.routeToken = expiredRouteToken(c)
        c.table.apply({ routes: [{ ...c.route, state: 'asleep' }] })
        c.hooks.wake = () => {}
      }
      const opened = await fetch(endpoint, {
        ...options,
        signal: AbortSignal.timeout(SECOND_MS),
      })
      expect(opened.status).toBe(StatusCodes.OK)
      const url = new URL(((await opened.json()) as { url: string }).url)
      if (tool === 'browser') {
        const withoutAccess = new URL(url)
        withoutAccess.search = ''
        expect((await c.proxy.fetch(new Request(withoutAccess)))?.status).toBe(
          StatusCodes.FORBIDDEN,
        )
      } else {
        expect(c.wakes).toBe(1)
        expect(c.table.held.get(c.route.id)?.state).toBe('asleep')
      }
      const port =
        tool === 'browser'
          ? TOOL_DEFAULTS.browserPort
          : TOOL_DEFAULTS.desktopPort
      const publicPage = await c.proxy.fetch(
        new Request(`${c.url}/ports/${port}${url.pathname}${url.search}`),
      )
      expect(publicPage?.status).toBe(StatusCodes.OK)
      expect(await publicPage?.text()).toBe('tool available')
      expect(
        c.calls.filter((call) => call === 'GET /_hermitbox/ports'),
      ).toHaveLength(1)
    } finally {
      c.close()
    }
  })
}

for (const state of ['missing', 'expired'] as const) {
  test(`MCP port tools refresh immediately while the route token is ${state}`, async () => {
    const c = agentContext()
    try {
      if (!c.route.agent) throw new Error('Missing fixture agent')
      const mcp = (method: string, params?: unknown) =>
        fetch(`${c.url}/_hermitbox/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${c.token()}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      const healthy = await mcp('tools/list')
      expect(healthy.status).toBe(StatusCodes.OK)
      await healthy.body?.cancel()
      expect(c.calls).toEqual(['POST /_hermitbox/mcp'])

      if (state === 'expired') c.route.agent.routeToken = expiredRouteToken(c)
      else delete c.route.agent.routeToken
      c.table.apply({ routes: [c.route] })
      const port = 3000
      const app = `${c.url}/ports/${port}/`
      const added = await mcp('tools/call', {
        name: 'expose',
        arguments: { port },
      })
      expect(added.status).toBe(StatusCodes.OK)
      await added.body?.cancel()
      expect(await (await c.proxy.fetch(new Request(app)))?.text()).toBe(
        'exposed-app',
      )
      const removed = await mcp('tools/call', {
        name: 'unexpose',
        arguments: { port },
      })
      expect(removed.status).toBe(StatusCodes.OK)
      await removed.body?.cancel()
      expect((await c.proxy.fetch(new Request(app)))?.status).toBe(
        StatusCodes.NOT_FOUND,
      )
      expect(c.calls).toEqual([
        'POST /_hermitbox/mcp',
        'POST /_hermitbox/mcp',
        'GET /_hermitbox/ports',
        'POST /_hermitbox/mcp',
        'GET /_hermitbox/ports',
      ])
    } finally {
      c.close()
    }
  })
}

test('a failed optional port refresh cannot hide the accepted mutation', async () => {
  const c = agentContext()
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    delete c.route.agent.routeToken
    c.table.apply({ routes: [c.route] })
    c.hooks.ports = () => new Response('unreadable port list')
    const port = 3000
    const added = await fetch(`${c.url}/_hermitbox/ports`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${c.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ port }),
    })
    expect(added.status).toBe(StatusCodes.OK)
    expect(await added.json()).toMatchObject({ port })
    expect(
      (await c.proxy.fetch(new Request('http://one-3000.sandboxes.test/')))
        ?.status,
    ).toBe(StatusCodes.NOT_FOUND)
    expect(c.calls).toEqual(['POST /_hermitbox/ports', 'GET /_hermitbox/ports'])
  } finally {
    c.close()
  }
})

for (const change of ['port revision', 'agent destination'] as const) {
  test(`a new ${change} does not wait for an older assignment refresh`, async () => {
    const c = agentContext()
    const started = Promise.withResolvers<void>()
    const oldList = Promise.withResolvers<Response>()
    const timeout = new AbortController()
    const requests: Promise<Response | undefined>[] = []
    const port = 3000
    const app = `${c.url}/ports/${port}/`
    const assignment = { port, slot: 1, url: app }
    const revision = change === 'port revision' ? 1 : 0
    const assignments = () => Response.json({ revision, ports: [assignment] })
    let reads = 0
    const replacement =
      change === 'agent destination'
        ? Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(request) {
              expect(request.method).toBe('GET')
              expect(new URL(request.url).pathname).toBe('/_hermitbox/ports')
              expect(sandboxToken(requestToken(request), c.route)?.scope).toBe(
                'routes',
              )
              reads++
              return assignments()
            },
          })
        : undefined
    try {
      if (!c.route.agent) throw new Error('Missing fixture agent')
      c.hooks.ports = () => {
        if (++reads > 1 && !replacement) return assignments()
        started.resolve()
        return oldList.promise
      }
      const older = c.proxy.fetch(new Request(`${c.url}/ports/3001/`))
      requests.push(older)
      expect(
        await Promise.race([
          started.promise.then(() => true),
          pause(SECOND_MS, false, { signal: timeout.signal }),
        ]),
      ).toBe(true)
      const currentRoute = replacement
        ? { ...c.route, destination: `127.0.0.1:${replacement.port}` }
        : {
            ...c.route,
            agent: {
              ...c.route.agent,
              manifest: {
                ...c.route.agent.manifest,
                portRevision: revision,
                exposed: [assignment],
              },
            },
          }
      c.table.apply({ routes: [currentRoute] })
      const current = c.proxy.fetch(new Request(app))
      requests.push(current)
      const response = await Promise.race([
        current,
        pause(SECOND_MS, null, { signal: timeout.signal }),
      ])
      expect(response?.status).toBe(StatusCodes.OK)
      expect(await response?.text()).toBe('exposed-app')

      oldList.resolve(Response.json({ revision: 0, ports: [] }))
      expect((await older)?.status).toBe(StatusCodes.NOT_FOUND)
      expect(await (await c.proxy.fetch(new Request(app)))?.text()).toBe(
        'exposed-app',
      )
      expect(reads).toBe(2)
    } finally {
      timeout.abort()
      oldList.resolve(Response.json({ revision: 0, ports: [] }))
      for (const pending of requests)
        await pending.then(
          (response) =>
            response?.bodyUsed ? undefined : response?.body?.cancel(),
          () => {},
        )
      replacement?.stop(true)
      c.close()
    }
  })
}

test('a public port uses the assignment confirmed on wake', async () => {
  const c = agentContext()
  const resumed = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('resumed'),
  })
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    const exposed = [{ port: 3000, slot: 1 }]
    const agent = {
      ...c.route.agent,
      manifest: { ...c.route.agent.manifest, exposed },
    }
    c.table.apply({ routes: [{ ...c.route, agent, state: 'asleep' }] })
    c.hooks.wake = () => {
      const spares = [
        {
          port: 1,
          hostPort: resumed.port as number,
          endpoints: [`127.0.0.1:${resumed.port}`],
        },
      ]
      c.table.apply({
        routes: [
          {
            ...c.route,
            agent: {
              ...agent,
              manifest: { ...agent.manifest, portRevision: 1, spares },
            },
          },
        ],
      })
    }
    c.hooks.ports = () => Response.json({ revision: 1, ports: exposed })
    const response = await c.proxy.fetch(new Request(`${c.url}/ports/3000/`))
    expect(await response?.text()).toBe('resumed')
    expect(c.wakes).toBe(1)
  } finally {
    resumed.stop(true)
    c.close()
  }
})

test('a completed port lookup applies only to the current route revision', async () => {
  const c = agentContext()
  const started = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<Response>()
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    c.hooks.ports = () => {
      started.resolve()
      return reply.promise
    }
    // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private method under test
    const pending = c.proxy['exposed'](c.route)
    await started.promise
    c.table.apply({
      routes: [
        {
          ...c.route,
          agent: {
            ...c.route.agent,
            manifest: { ...c.route.agent.manifest, portRevision: 1 },
          },
        },
      ],
    })
    reply.resolve(
      Response.json({ revision: 0, ports: [{ port: 3000, slot: 1 }] }),
    )
    expect(await pending).toEqual([])
    expect(c.proxy.ports.has(c.route.sandbox)).toBe(false)
  } finally {
    reply.resolve(Response.json({ revision: 0, ports: [] }))
    c.close()
  }
})

test('a confirmed empty port list serves repeated misses until a signed change', async () => {
  const c = agentContext()
  try {
    const lookup = () => c.proxy.fetch(new Request(`${c.url}/ports/3000/`))
    expect((await lookup())?.status).toBe(StatusCodes.NOT_FOUND)
    expect((await lookup())?.status).toBe(StatusCodes.NOT_FOUND)
    expect(c.calls).toEqual(['GET /_hermitbox/ports'])
    const resp = await fetch(`${c.url}/_hermitbox/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${c.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'expose', arguments: { port: 3000 } },
      }),
    })
    expect(resp.status).toBe(StatusCodes.OK)
    await resp.body?.cancel()
    expect(await (await lookup())?.text()).toBe('exposed-app')
    expect(c.calls).toEqual([
      'GET /_hermitbox/ports',
      'POST /_hermitbox/mcp',
      'GET /_hermitbox/ports',
    ])
  } finally {
    c.close()
  }
})

test('a port mutation replaces an earlier pending assignment refresh', async () => {
  const c = agentContext()
  const started = Promise.withResolvers<void>()
  const oldList = Promise.withResolvers<Response>()
  const timeout = new AbortController()
  const requests: Promise<Response>[] = []
  const port = 3000
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    delete c.route.agent.routeToken
    c.table.apply({ routes: [c.route] })
    c.hooks.ports = () => {
      if (c.calls.filter((call) => call === 'GET /_hermitbox/ports').length > 1)
        return
      started.resolve()
      return oldList.promise
    }
    const ports = `${c.url}/_hermitbox/ports`
    const headers = {
      authorization: `Bearer ${c.token()}`,
      'content-type': 'application/json',
    }
    const added = fetch(ports, {
      method: 'POST',
      headers,
      body: JSON.stringify({ port }),
    })
    requests.push(added)
    expect(
      await Promise.race([
        started.promise.then(() => true),
        pause(SECOND_MS, false, { signal: timeout.signal }),
      ]),
    ).toBe(true)
    const removed = fetch(`${ports}/${port}`, { method: 'DELETE', headers })
    requests.push(removed)
    const confirmation = await Promise.race([
      removed,
      pause(SECOND_MS, null, { signal: timeout.signal }),
    ])
    expect(confirmation?.status).toBe(StatusCodes.NO_CONTENT)
    const app = 'http://one-3000.sandboxes.test/'
    oldList.resolve(Response.json({ ports: [{ port, slot: 1, url: app }] }))
    expect((await added).status).toBe(StatusCodes.OK)
    expect((await c.proxy.fetch(new Request(app)))?.status).toBe(
      StatusCodes.NOT_FOUND,
    )
  } finally {
    timeout.abort()
    oldList.resolve(Response.json({ ports: [] }))
    for (const pending of requests)
      await pending.then(
        (response) => response.body?.cancel(),
        () => {},
      )
    c.close()
  }
})

test('the HTTP edge gives each control relay and local refusal a child trace', async () => {
  const c = agentContext('trace')
  let received: string | null = null
  const control = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      received = request.headers.get('traceparent')
      return Response.json({ ok: true })
    },
  })
  try {
    const parent = '00-db769237d899663f52645abebb105cd7-0f59e96973eb2b42-01'
    c.proxy.useControl(control.url.href)
    const forwarded = await fetch(new URL('/v1/project', c.proxy.server.url), {
      headers: { traceparent: parent },
    })
    expect(await forwarded.json()).toEqual({ ok: true })
    expect(received).toMatch(
      /^00-db769237d899663f52645abebb105cd7-[a-f0-9]{16}-01$/,
    )
    expect(received).not.toBe(parent)
    expect(forwarded.headers.get('traceparent')).toBe(received)
    const refused = await fetch(`${c.url}/_hermitbox/health`, {
      headers: { traceparent: parent },
    })
    expect(refused.status).toBe(StatusCodes.UNAUTHORIZED)
    const local = refused.headers.get('traceparent')
    expect(local).toMatch(
      /^00-db769237d899663f52645abebb105cd7-[a-f0-9]{16}-01$/,
    )
    expect(local).not.toBe(parent)
    expect(local).not.toBe(received)
  } finally {
    c.close()
    control.stop(true)
  }
})

test('a preview request that woke the sandbox waits for its app to listen', async () => {
  const c = agentContext()
  // The woken app refuses its first connections, as a dev server that is still starting does.
  let refused = 0
  const resumed = createServer((socket) => {
    if (refused < 2) {
      refused++
      socket.resetAndDestroy()
      return
    }
    socket.end(
      'HTTP/1.1 200 OK\r\ncontent-length: 7\r\nconnection: close\r\n\r\nresumed',
    )
  })
  await new Promise<void>((resolve) => resumed.listen(0, '127.0.0.1', resolve))
  const port = (resumed.address() as AddressInfo).port
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    const exposed = [{ port: 3000, slot: 1 }]
    const agent = {
      ...c.route.agent,
      manifest: { ...c.route.agent.manifest, exposed },
    }
    c.table.apply({ routes: [{ ...c.route, agent, state: 'asleep' }] })
    c.hooks.wake = () => {
      const spares = [
        { port: 1, hostPort: port, endpoints: [`127.0.0.1:${port}`] },
      ]
      c.table.apply({
        routes: [
          {
            ...c.route,
            agent: {
              ...agent,
              manifest: { ...agent.manifest, portRevision: 1, spares },
            },
          },
        ],
      })
    }
    c.hooks.ports = () => Response.json({ revision: 1, ports: exposed })
    const response = await c.proxy.fetch(new Request(`${c.url}/ports/3000/`))
    expect(response?.status).toBe(StatusCodes.OK)
    expect(await response?.text()).toBe('resumed')
    expect(refused).toBe(2)
  } finally {
    resumed.close()
    c.close()
  }
})

test('a woken preview waits through the route lists its wake changed', async () => {
  const c = agentContext()
  let awake: () => void = () => {}
  let stale: () => void = () => {}
  let refused = 0
  const resumed = createServer((socket) => {
    if (refused < 2) {
      // A list read before the wake ended arrives first, then the woken route.
      ;[stale, awake][refused]?.()
      refused++
      socket.resetAndDestroy()
      return
    }
    socket.end(
      'HTTP/1.1 200 OK\r\ncontent-length: 7\r\nconnection: close\r\n\r\nresumed',
    )
  })
  await new Promise<void>((resolve) => resumed.listen(0, '127.0.0.1', resolve))
  const port = (resumed.address() as AddressInfo).port
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    const exposed = [{ port: 3000, slot: 1 }]
    const agent = {
      ...c.route.agent,
      manifest: { ...c.route.agent.manifest, exposed },
    }
    const woken = {
      ...c.route,
      agent: {
        ...agent,
        manifest: {
          ...agent.manifest,
          portRevision: 1,
          spares: [
            { port: 1, hostPort: port, endpoints: [`127.0.0.1:${port}`] },
          ],
        },
      },
    }
    c.table.apply({ routes: [{ ...c.route, agent, state: 'asleep' }] })
    c.hooks.wake = () => c.table.apply({ routes: [woken] })
    stale = () => c.table.apply({ routes: [{ ...woken, state: 'asleep' }] })
    awake = () => c.table.apply({ routes: [woken] })
    c.hooks.ports = () => Response.json({ revision: 1, ports: exposed })
    const response = await c.proxy.fetch(new Request(`${c.url}/ports/3000/`))
    expect(response?.status).toBe(StatusCodes.OK)
    expect(await response?.text()).toBe('resumed')
    expect(refused).toBe(2)
  } finally {
    resumed.close()
    c.close()
  }
})

test('a preview sent as its sandbox fell asleep wakes it and is answered', async () => {
  const c = agentContext()
  let asleep: () => void = () => {}
  let held = 0
  // A paused app accepts the connection and answers nothing, until the route says it sleeps.
  const paused = createServer((socket) => {
    if (held++ === 0) {
      setTimeout(asleep, SECOND_MS / 10)
      return
    }
    socket.end(
      'HTTP/1.1 200 OK\r\ncontent-length: 5\r\nconnection: close\r\n\r\nwoken',
    )
  })
  await new Promise<void>((resolve) => paused.listen(0, '127.0.0.1', resolve))
  const port = (paused.address() as AddressInfo).port
  try {
    if (!c.route.agent) throw new Error('Missing fixture agent')
    const exposed = [{ port: 3000, slot: 1 }]
    const running = {
      ...c.route,
      agent: {
        ...c.route.agent,
        manifest: {
          ...c.route.agent.manifest,
          exposed,
          portRevision: 1,
          spares: [
            { port: 1, hostPort: port, endpoints: [`127.0.0.1:${port}`] },
          ],
        },
      },
    }
    c.table.apply({ routes: [running] })
    c.hooks.ports = () => Response.json({ revision: 1, ports: exposed })
    asleep = () => c.table.apply({ routes: [{ ...running, state: 'asleep' }] })
    c.hooks.wake = () => c.table.apply({ routes: [running] })
    const response = await c.proxy.fetch(new Request(`${c.url}/ports/3000/`))
    expect(response?.status).toBe(StatusCodes.OK)
    expect(await response?.text()).toBe('woken')
    expect(c.wakes).toBe(1)
  } finally {
    paused.close()
    c.close()
  }
})

// A server with a domain serves its API behind the edge's managed unix socket. A long poll (a
// command's output, a wait) sends nothing until it ends, so it must outlast Bun's idle limit.
test(
  'a long poll through the managed socket outlasts the idle limit',
  async () => {
    const c = agentContext()
    const socket = join(
      mkdtempSync(join(tmpdir(), 'edge-managed-')),
      'api.sock',
    )
    try {
      c.proxy.enableManagedApi(socket)
      c.hooks.ports = async () => {
        await pause(12 * SECOND_MS)
        return Response.json({ ports: [] })
      }
      const response = await fetch(
        `${c.url.replace(/^http:\/\/[^/]+/, 'http://api.test')}/_hermitbox/ports`,
        { unix: socket, headers: { authorization: `Bearer ${c.token()}` } },
      )
      expect(response.status).toBe(StatusCodes.OK)
      expect(await response.json()).toEqual({ ports: [] })
    } finally {
      c.close()
    }
  },
  30 * SECOND_MS,
)
