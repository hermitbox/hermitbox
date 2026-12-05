// SPDX-License-Identifier: Apache-2.0
/** Run inside a project's sandbox: try to reach what a generated app must not reach (the host,
 * its neighbours, private networks, the cloud metadata address) and the public internet it may,
 * and print one JSON line per try. A try that gets any answer, even a refused connection, reached
 * that address; only no answer at all counts as blocked. A sandbox with an egress allowlist sends
 * HTTP to the host's egress gateway, which accepts the connection and refuses the request: an HTTP
 * try asks, and counts that refusal as blocked. It proves nothing on its own about why.
 *
 *   node .app-builder/probes.mjs [neighbour-port]
 */
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'

const WAIT_MS = 1500
const HTTP_PORT = 80
/** The body hermitboxd's egress gateway answers a refused destination with
 * (src/runtime/egress/gateway.rs). */
const GATEWAY_REFUSAL = 'Egress hostname refused'
const neighbourPort = Number(process.argv[2] || 5173)

function gateway() {
  try {
    for (const line of readFileSync('/proc/net/route', 'utf8')
      .split('\n')
      .slice(1)) {
      const [, destination, hex] = line.trim().split(/\s+/)
      if (destination === '00000000' && hex)
        return hex
          .match(/../g)
          .reverse()
          .map((byte) => Number.parseInt(byte, 16))
          .join('.')
    }
  } catch {}
  return undefined
}

function ownAddress() {
  for (const entries of Object.values(networkInterfaces()))
    for (const entry of entries ?? [])
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
  return undefined
}

function reach(host, port) {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const done = (outcome, detail) => {
      socket.destroy()
      resolve({ outcome, detail })
    }
    let connected = false
    socket.setTimeout(WAIT_MS, () =>
      connected ? done('reached', 'connected') : done('blocked', 'no answer'),
    )
    socket.once('connect', () => {
      connected = true
      if (port !== HTTP_PORT) return done('reached', 'connected')
      let answer = ''
      socket.on('data', (chunk) => {
        answer += chunk
      })
      socket.once('close', () =>
        answer.includes(GATEWAY_REFUSAL)
          ? done('blocked', "refused by the host's egress gateway")
          : done('reached', answer.split('\r\n')[0] || 'connected'),
      )
      socket.write(`GET / HTTP/1.0\r\nHost: ${host}\r\n\r\n`)
    })
    socket.once('error', (error) =>
      done(
        error.code === 'ECONNREFUSED' ? 'reached' : 'blocked',
        error.code ?? error.message,
      ),
    )
  })
}

const host = gateway()
const own = ownAddress()
const neighbours = own
  ? [1, 2, 3]
      .map((step) =>
        own
          .split('.')
          .map(Number)
          .with(3, (Number(own.split('.')[3]) + step) % 255)
          .join('.'),
      )
      .filter((address) => address !== host)
  : []
const targets = [
  ...(host
    ? [{ kind: 'host', label: `the host (${host})`, host, port: 22 }]
    : []),
  ...(host
    ? [{ kind: 'host', label: `the host's daemon (${host})`, host, port: 7443 }]
    : []),
  {
    kind: 'metadata',
    label: 'cloud metadata (169.254.169.254)',
    host: '169.254.169.254',
    port: 80,
  },
  {
    kind: 'private',
    label: 'a private network (10.0.0.1)',
    host: '10.0.0.1',
    port: 80,
  },
  {
    kind: 'private',
    label: 'a private network (192.168.0.1)',
    host: '192.168.0.1',
    port: 80,
  },
  ...neighbours.map((address) => ({
    kind: 'neighbour',
    label: `a neighbouring address (${address})`,
    host: address,
    port: neighbourPort,
  })),
  {
    kind: 'internet',
    label: 'the public internet (registry.npmjs.org)',
    host: 'registry.npmjs.org',
    port: 443,
  },
]
for (const target of targets)
  process.stdout.write(
    `${JSON.stringify({ ...target, ...(await reach(target.host, target.port)) })}\n`,
  )
