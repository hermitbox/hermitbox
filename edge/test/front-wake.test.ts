// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A TCP front's connection to a sleeping sandbox, through real local sockets: it waits for a
 * woken port to listen, reports the session at the epoch it reached, refuses a denied wake or an
 * unknown host, writes the SSH forward ahead of the client's bytes, and closes rather than reach a
 * copy older than the route it holds. Relay timing is relay.test.ts's.
 */
import { expect, test } from 'bun:test'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import agentContract from '../../agent/openapi.json'
import { SECOND_MS } from '../../control/src/durations.ts'
import { HTTP_FRONT_PORT } from '../../control/src/edge-headers.ts'
import { front } from '../src/front.ts'
import { Hold } from '../src/hold.ts'
import { Gate } from '../src/limits.ts'
import { Metrics } from '../src/metrics.ts'
import { RouteTable } from '../src/routes.ts'
import type { EdgeRoute, WakeResult } from '../src/wire.ts'

const RAW_PORT = 20_022
const gate = () =>
  new Gate({
    address: {
      connections: { perSecond: 50, burst: 50 },
      greeting: 10,
      open: 64,
    },
    server: { connections: { perSecond: 50, burst: 100 }, open: 300 },
  })
type Session = { id: string; epoch: number; event: string; sandbox: string }

/** A front over `table` whose wakes `answer` gives, recording sessions and wake requests. */
async function edgeFront(
  table: RouteTable,
  answer: (route: string) => Promise<WakeResult>,
  kind: EdgeRoute['front'] = 'http',
) {
  const sessions: Session[] = []
  const asked: string[] = []
  const metrics = new Metrics()
  const listener = await front({
    host: '127.0.0.1',
    port: 0,
    kind,
    routePort: kind === 'port' ? RAW_PORT : HTTP_FRONT_PORT,
    table,
    hold: new Hold(async (route) => {
      asked.push(route)
      return answer(route)
    }),
    gate: gate(),
    holdMs: 3 * SECOND_MS,
    greetingMs: SECOND_MS,
    bufferBytes: 64 * 1024,
    metrics,
    session: (id, route, event) =>
      sessions.push({ id, epoch: route.epoch, event, sandbox: route.sandbox }),
  })
  return {
    sessions,
    asked,
    metrics,
    port: (listener.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        listener.closeClients()
        listener.close(() => resolve())
      }),
  }
}

/** A port nothing listens on yet. */
async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** Sends `bytes` and resolves with everything the front answers until it closes. */
function exchange(port: number, bytes: string) {
  return new Promise<string>((resolve) => {
    const socket: Socket = connect(port, '127.0.0.1', () => socket.write(bytes))
    let answer = ''
    socket.on('data', (chunk) => {
      answer += chunk.toString('latin1')
    })
    socket.on('error', () => undefined)
    socket.on('close', () => resolve(answer))
  })
}

const asleep = (): EdgeRoute => ({
  id: 's:http',
  sandbox: 's',
  hostname: 's.test',
  port: 'http',
  front: 'http',
  publicPort: HTTP_FRONT_PORT,
  destination: '0.0.0.0:0',
  epoch: 1,
  state: 'asleep',
})
const get = 'GET / HTTP/1.1\r\nHost: s.test\r\nConnection: close\r\n\r\n'

test('a request to a sleeping sandbox waits for its woken port to listen, then reaches it', async () => {
  const port = await freePort()
  const destination = `127.0.0.1:${port}`
  const table = new RouteTable()
  table.apply({ routes: [asleep()] })
  const edge = await edgeFront(table, async () => {
    // The node answers ready a moment before the application inside binds its port.
    table.apply({
      routes: [{ ...asleep(), state: undefined, destination, epoch: 2 }],
    })
    return { outcome: 'ready', destination, epoch: 2 }
  })
  let upstream: ReturnType<typeof Bun.serve> | undefined
  const late = setTimeout(() => {
    upstream = Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch: () => new Response('awake'),
    })
  }, SECOND_MS / 2)
  try {
    const answer = await exchange(edge.port, get)
    expect(answer).toStartWith('HTTP/1.1 200')
    expect(answer).toEndWith('awake')
    expect(edge.asked.length).toBeGreaterThan(1)
    expect(edge.sessions.map((s) => [s.event, s.epoch])).toEqual([
      ['connect', 2],
      ['disconnect', 2],
    ])
    expect(edge.sessions[0]?.id).toBe(edge.sessions[1]?.id as string)
    expect(
      edge.metrics.counters.get('hermitbox_edge_wakes_total{reason="ready"}'),
    ).toBe(1)
  } finally {
    clearTimeout(late)
    upstream?.stop(true)
    await edge.close()
  }
})

test('a denied wake or an unknown host closes the connection without a session', async () => {
  const table = new RouteTable()
  table.apply({ routes: [asleep()] })
  const edge = await edgeFront(table, async () => ({
    outcome: 'denied',
    reason: 'deleted',
  }))
  try {
    expect(await exchange(edge.port, get)).toBe('')
    expect(edge.asked).toEqual(['s:http'])
    expect(
      await exchange(
        edge.port,
        'GET / HTTP/1.1\r\nHost: other.test\r\nConnection: close\r\n\r\n',
      ),
    ).toBe('')
    expect(edge.asked).toEqual(['s:http'])
    expect(edge.sessions).toEqual([])
    expect(
      edge.metrics.counters.get('hermitbox_edge_wakes_total{reason="failed"}'),
    ).toBe(2)
  } finally {
    await edge.close()
  }
})

test('a wake that answers an older copy than the route held closes the connection', async () => {
  let reached = 0
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      reached++
      return new Response('old copy')
    },
  })
  const destination = `127.0.0.1:${upstream.port}`
  const table = new RouteTable()
  table.apply({ routes: [{ ...asleep(), epoch: 3 }] })
  // A delayed answer about epoch 2, after the sandbox moved on to epoch 3.
  const edge = await edgeFront(table, async () => ({
    outcome: 'ready',
    destination,
    epoch: 2,
  }))
  try {
    expect(await exchange(edge.port, get)).toBe('')
    expect(reached).toBe(0)
    expect(edge.sessions).toEqual([])
  } finally {
    upstream.stop(true)
    await edge.close()
  }
})

test('an SSH route forwards its session to the agent ahead of the client bytes', async () => {
  const session = crypto.randomUUID()
  const received: Buffer[] = []
  const agent = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk)
      if (Buffer.concat(received).includes('SSH-2.0-client\r\n'))
        socket.end('SSH-2.0-server\r\n')
    })
  })
  await new Promise<void>((resolve) => agent.listen(0, '127.0.0.1', resolve))
  const destination = `127.0.0.1:${(agent.address() as AddressInfo).port}`
  const table = new RouteTable()
  table.apply({
    routes: [
      {
        id: 's:ssh',
        sandbox: 's',
        hostname: '',
        port: 'ssh',
        front: 'port',
        publicPort: RAW_PORT,
        destination,
        epoch: 1,
        ssh: { targetPort: 22, session },
      },
    ],
  })
  const edge = await edgeFront(
    table,
    async () => ({ outcome: 'denied', reason: 'unused' }),
    'port',
  )
  try {
    expect(await exchange(edge.port, 'SSH-2.0-client\r\n')).toBe(
      'SSH-2.0-server\r\n',
    )
    const tools = agentContract['x-hermitbox-tools']
    expect(Buffer.concat(received).toString('latin1')).toBe(
      `CONNECT / HTTP/1.1\r\n${tools.forwardHeader}: 22\r\n${tools.sshForwardHeader}: ${session}\r\n\r\nSSH-2.0-client\r\n`,
    )
    expect(edge.asked).toEqual([])
    expect(edge.sessions.map((s) => s.event)).toEqual(['connect', 'disconnect'])
  } finally {
    await edge.close()
    await new Promise<void>((resolve) => agent.close(() => resolve()))
  }
})
