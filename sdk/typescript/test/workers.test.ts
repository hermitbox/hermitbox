// SPDX-License-Identifier: Apache-2.0
/** In a Cloudflare Worker the SDK opens the agent's sockets through its `fetch` with an `Upgrade` header, and uses the socket once accepted. */
import { afterEach, expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../src/generated/defaults.ts'
import { Hermitbox, HermitboxError } from '../src/index.ts'

const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
function asWorker() {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Cloudflare-Workers' },
    configurable: true,
  })
}
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'navigator', original)
})

/** A Worker's socket from an upgraded `fetch`: it delivers nothing until accepted. */
class WorkerSocket extends EventTarget {
  accepted = false
  sent: string[] = []
  accept() {
    this.accepted = true
  }
  send(data: string) {
    if (!this.accepted) throw new Error('send before accept')
    this.sent.push(data)
  }
  close() {
    this.dispatchEvent(new Event('close'))
  }
}

const view = {
  id: 'one',
  isolation: 'container',
  state: 'running',
  agent: { url: 'https://agent' },
  files: true,
  endpoints: [],
}
function client(answer: (url: URL, headers: Headers) => Response | undefined) {
  const calls: Array<{ url: URL; headers: Headers }> = []
  const hermitbox = new Hermitbox({
    url: 'https://control',
    key: 'project-secret',
    fetch: (async (input, init) => {
      const url = new URL(String(input)),
        headers = new Headers(init?.headers)
      calls.push({ url, headers })
      if (url.hostname === 'control') {
        if (url.pathname.endsWith('/token'))
          return Response.json({
            token: 'sandbox-token',
            expiresAt:
              Date.now() / SDK_DEFAULTS.secondMs +
              SDK_DEFAULTS.tokenRenewBeforeSeconds +
              60,
            epoch: 1,
            url: 'https://agent/',
            publicKey: 'public',
          })
        if (url.pathname === '/v1/sandboxes') return Response.json(view)
        return Response.json({ sandbox: view })
      }
      return answer(url, headers) ?? Response.json({})
    }) as typeof fetch,
  })
  return { hermitbox, calls }
}

test('a terminal in a Worker is an upgraded fetch with the token as a subprotocol', async () => {
  asWorker()
  const socket = new WorkerSocket()
  const { hermitbox, calls } = client((url) =>
    url.pathname === '/_hermitbox/terminal'
      ? Object.assign(new Response(null), { webSocket: socket })
      : undefined,
  )
  const box = await hermitbox.sandbox({ image: 'scratch' })
  const terminal = await box.terminal({ cols: 100, rows: 30 })

  const upgrade = calls.find((c) => c.url.pathname === '/_hermitbox/terminal')
  expect(upgrade?.url.protocol).toBe('https:')
  expect(upgrade?.headers.get('upgrade')).toBe('websocket')
  expect(upgrade?.headers.get('sec-websocket-protocol')).toBe(
    'hermitbox, hermitbox-token.sandbox-token',
  )
  expect(upgrade?.headers.get('authorization')).toBeNull()
  expect(socket.accepted).toBe(true)
  expect(JSON.parse(socket.sent[0] ?? '')).toEqual({
    type: 'resize',
    cols: 100,
    rows: 30,
  })

  const events = terminal.events()
  socket.dispatchEvent(
    new MessageEvent('message', {
      data: JSON.stringify({
        type: 'output',
        stream: 'stdout',
        bytes: btoa('$ '),
      }),
    }),
  )
  expect((await events.next()).value).toEqual({
    type: 'output',
    stream: 'stdout',
    bytes: btoa('$ '),
  })
})

test('a refused upgrade in a Worker is an error naming the status', async () => {
  asWorker()
  const { hermitbox } = client(() => new Response('no', { status: 403 }))
  const box = await hermitbox.sandbox({ image: 'scratch' })
  const error = await box.terminal().catch((e: unknown) => e)
  expect(error).toBeInstanceOf(HermitboxError)
  expect((error as HermitboxError).status).toBe(403)
})

test('the default fetch is called with the global this, as a Worker requires', async () => {
  const fetch = globalThis.fetch
  let self: unknown
  globalThis.fetch = function (this: unknown) {
    self = this
    return Promise.resolve(Response.json({ templates: [] }))
  } as unknown as typeof fetch
  try {
    await new Hermitbox({ url: 'https://control', key: 'k' }).templates()
  } finally {
    globalThis.fetch = fetch
  }
  expect(self).toBe(globalThis)
})
