// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Per-sandbox ordering of edge report calls (`/visits`, `/sessions`, `/idle`): a fast
 * disconnect arriving while `/sessions` connect is slow in transit must wait for the connect
 * sequence to finish before sending disconnect and `/idle`. Relay mechanics belong to `relay.test.ts`.
 */
import { expect, test } from 'bun:test'
import type { AddressInfo } from 'node:net'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import {
  HTTP_FRONT_PORT,
  ROUTES_VERSION_HEADER,
} from '../../control/src/edge-headers.ts'
import { startEdge } from '../src/agent.ts'
import { edgeConfig } from '../src/config.ts'
import type { EdgeRoutes } from '../src/wire.ts'

test('edge delivers connect, disconnect, and idle reports for a sandbox in FIFO order', async () => {
  const events: string[] = []
  const sandbox = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('ok'),
  })

  const routesPayload: EdgeRoutes = {
    routes: [
      {
        id: 'sbx-order:web',
        sandbox: 'sbx-order',
        hostname: 'box.sandboxes.test',
        port: 'web',
        front: 'http',
        publicPort: HTTP_FRONT_PORT,
        destination: `127.0.0.1:${sandbox.port}`,
        epoch: 1,
      },
    ],
  }

  const control = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname
      if (request.method === 'GET' && path === '/edge/v1/routes') {
        return new Response(JSON.stringify(routesPayload), {
          status: StatusCodes.OK,
          headers: {
            'content-type': 'application/json',
            etag: '"v1"',
            [ROUTES_VERSION_HEADER]: '1',
          },
        })
      }
      if (request.method === 'POST' && path === '/edge/v1/visits') {
        const body = (await request.json()) as {
          reports: Array<{ event: string }>
        }
        for (const item of body.reports) {
          events.push(`visit:${item.event}`)
        }
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (request.method === 'POST' && path === '/edge/v1/sessions') {
        const body = (await request.json()) as { event: string }
        if (body.event === 'connect') {
          await Bun.sleep(SECOND_MS / 10)
        }
        events.push(`session:${body.event}`)
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (request.method === 'POST' && path === '/edge/v1/idle') {
        events.push('idle')
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      return new Response(null, { status: StatusCodes.NOT_FOUND })
    },
  })

  let edge: Awaited<ReturnType<typeof startEdge>> | undefined
  try {
    edge = await startEdge(
      edgeConfig({
        HERMITBOX_CONTROL_URL: control.url.href,
        HERMITBOX_EDGE_TOKEN: 'edge-token-for-the-edge-session-order-test',
        HERMITBOX_EDGE_ID: 'order-edge',
        HERMITBOX_EDGE_HOST: '127.0.0.1',
        HERMITBOX_EDGE_HTTP_ONLY: '1',
        HERMITBOX_EDGE_HTTP_PORT: '0',
        HERMITBOX_EDGE_METRICS_PORT: '0',
      }),
    )
    const listener = edge.listeners.get(`http:${HTTP_FRONT_PORT}`)
    if (!listener) throw new Error('The edge has no HTTP front')
    const frontUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/`
    const response = await fetch(frontUrl, {
      headers: { host: 'box.sandboxes.test', connection: 'close' },
      keepalive: false,
    })
    expect(await response.text()).toBe('ok')

    const deadline = Date.now() + 5 * SECOND_MS
    while (!events.includes('idle')) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for idle report; saw ${JSON.stringify(events)}`,
        )
      }
      await Bun.sleep(SECOND_MS / 50)
    }

    expect(events).toEqual([
      'visit:connect',
      'session:connect',
      'visit:disconnect',
      'session:disconnect',
      'idle',
    ])
  } finally {
    await edge?.stop()
    control.stop(true)
    sandbox.stop(true)
  }
})
