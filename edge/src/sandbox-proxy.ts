// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Direct agent HTTP/websocket relay. Verification precedes wake; exposed application forwards
 * require an assigned spare. Route and output state stay in memory; this module has no control
 * database client and makes no lifecycle call for a ready route. */
import { chmodSync } from 'node:fs'
import { METHODS } from 'node:http'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { SECOND_MS } from '../../control/src/durations.ts'
import { AGENT_ROUTE_PORT } from '../../control/src/edge-headers.ts'
import {
  recordHttpResult,
  ServiceTracing,
} from '../../control/src/service-tracing.ts'
import { PUBLIC_TLS_CURVES, TLS13_ONLY_OPTIONS } from '../../control/src/tls.ts'
import { WELCOME_DETAILS_PATH } from '../../control/src/welcome-path.ts'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import type { Hold } from './hold.ts'
import { responseHeaders } from './response-headers.ts'
import type { RouteTable } from './routes.ts'
import {
  fileToken,
  requestToken,
  routeCapability,
  sandboxToken,
} from './sandbox-token.ts'
import type { EdgeRoute } from './wire.ts'

type Port = { port: number; slot: number; url: string }
type SocketState = {
  upstream: WebSocket
  close: () => void
  peer?: Bun.ServerWebSocket<SocketState>
  pending: Array<string | ArrayBuffer>
  pendingBytes: number
}
// RFC 6455 section 7.4.1: a peer closes a message stream that exceeds its bound with 1009.
const MESSAGE_TOO_BIG = 1009
class ReadinessFailure extends Error {
  constructor(readonly last: string) {
    super('Agent readiness failed')
  }
}
export class SandboxProxy {
  readonly ports = new Map<
    string,
    { key: string; revision: number; ports: Port[] }
  >()
  readonly pending = new Map<
    string,
    {
      key: string
      revision: number
      destination: string
      work: Promise<Port[]>
    }
  >()
  readonly server: ReturnType<typeof Bun.serve<SocketState>>
  private managedServer?: ReturnType<typeof Bun.serve<SocketState>>
  private tlsServer?: ReturnType<typeof Bun.serve<SocketState>>
  private control?: string
  readonly tracing: ServiceTracing
  readonly #ownsTracing: boolean
  useControl(origin: string) {
    this.control = origin.replace(/\/$/, '')
  }
  constructor(
    readonly table: RouteTable,
    readonly hold: Hold,
    readonly holdMs: number,
    readonly activity: (route: EdgeRoute) => void = () => undefined,
    tracing?: ServiceTracing,
  ) {
    this.tracing = tracing ?? new ServiceTracing('hermitbox-edge')
    this.#ownsTracing = !tracing
    this.server = this.listen()
  }
  enableTls(tls: { cert: string; key: string }) {
    if (this.tlsServer) throw new Error('Agent TLS listener already started')
    this.tlsServer = this.listen(tls)
  }
  enableManagedApi(socket: string) {
    this.managedServer = this.listen(undefined, socket)
    chmodSync(socket, 0o660)
  }
  private listen(tls?: { cert: string; key: string }, unix?: string) {
    const options = {
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      fetch: (request, server) => this.fetch(request, server),
      error: (error) => this.relayFailure(error),
      websocket: {
        open: (socket) => {
          socket.data.peer = socket
          for (const message of socket.data.pending)
            if (socket.send(message) === 0) {
              socket.close()
              break
            }
          socket.data.pending = []
          socket.data.pendingBytes = 0
        },
        message: (socket, message) => {
          if (socket.data.upstream.readyState !== WebSocket.OPEN) {
            socket.close()
            return
          }
          socket.data.upstream.send(message)
          if (socket.data.upstream.bufferedAmount > 1024 * 1024) {
            socket.data.upstream.close()
            socket.close(MESSAGE_TOO_BIG)
          }
        },
        close: (socket) => {
          socket.data.upstream.close()
          socket.data.close()
        },
        drain: (socket) => {
          socket.data.upstream.resume()
          if (socket.data.upstream.bufferedAmount > 1024 * 1024)
            socket.close(MESSAGE_TOO_BIG, 'Terminal backpressure')
        },
        maxPayloadLength: 1024 * 1024,
        backpressureLimit: 1024 * 1024,
        closeOnBackpressureLimit: true,
      },
    } satisfies Bun.Serve.Options<SocketState, never>
    const serveTls: (Bun.TLSOptions & { ecdhCurve: string }) | undefined = tls
      ? {
          ...tls,
          secureOptions: TLS13_ONLY_OPTIONS,
          ecdhCurve: PUBLIC_TLS_CURVES,
        }
      : undefined
    // A relayed long poll (a command's output, a wait) sends nothing until it ends. Bun's default
    // closes a request after 10 idle seconds, and a per-request timeout of 0 doesn't lift that on a
    // unix socket, so every listener turns it off. Bun's types forbid idleTimeout on a unix
    // listener, but Bun honours it there (edge/test/sandbox-proxy.test.ts).
    return unix
      ? Bun.serve<SocketState>({
          ...options,
          unix,
          idleTimeout: 0,
        } as unknown as Bun.Serve.Options<SocketState, never>)
      : Bun.serve<SocketState>({
          ...options,
          tls: serveTls,
          hostname: '127.0.0.1',
          port: 0,
          idleTimeout: 0,
        })
  }
  destination(tls = false) {
    const server = tls ? this.tlsServer : this.server
    return server ? `127.0.0.1:${server.port}` : undefined
  }
  close() {
    this.server.stop(true)
    this.tlsServer?.stop(true)
    this.managedServer?.stop(true)
    if (this.#ownsTracing)
      void this.tracing
        .close()
        .catch((error) =>
          console.error(
            'Tracing close failed',
            error instanceof Error ? error.name : 'error',
          ),
        )
  }

  match(host: string, path: string): EdgeRoute | undefined {
    const alias =
      /^\/sandboxes\/([^/]+)\/(?:_hermitbox|ports\/\d+)(?:\/|$)/.exec(path)
    if (alias) return this.table.held.get(`${alias[1]}:${AGENT_ROUTE_PORT}`)
    const agents = [...this.table.held.values()].filter((route) => route.agent)
    const direct = agents.find(
      (route) => route.hostname === host && path.startsWith('/_hermitbox/'),
    )
    return (
      direct ??
      agents.find((route) => this.portFromHost(host, route) !== undefined)
    )
  }
  private portFromHost(host: string, route: EdgeRoute) {
    const suffix = route.hostname.slice(route.sandbox.length)
    if (!host.startsWith(`${route.sandbox}-`) || !host.endsWith(suffix))
      return undefined
    const text = host.slice(route.sandbox.length + 1, -suffix.length)
    return /^\d+$/.test(text) ? Number(text) : undefined
  }
  private key(route: EdgeRoute) {
    return `${route.epoch}:${route.agent?.manifest.publicKey}:${route.destination}`
  }
  private currentPortRoute(route: EdgeRoute) {
    const held = this.table.held.get(route.id)
    return (
      held?.agent !== undefined &&
      this.key(held) === this.key(route) &&
      held.agent.manifest.portRevision === route.agent?.manifest.portRevision
    )
  }
  private async exposed(
    route: EdgeRoute,
    {
      awakeDestination,
      sandboxCapability,
    }: { awakeDestination?: string; sandboxCapability?: string } = {},
  ): Promise<Port[]> {
    const key = this.key(route),
      cached = this.ports.get(route.sandbox)
    const revision = route.agent?.manifest.portRevision ?? 0
    const known =
      cached?.key === key && cached.revision >= revision
        ? cached.ports
        : undefined
    if (known) return known
    const capability = sandboxCapability ?? routeCapability(route)
    if ((route.state && !awakeDestination) || !capability)
      return (
        known ??
        this.validPorts(
          route.agent?.manifest.exposed.map((p) => ({
            ...p,
            url: `https://${route.sandbox}-${p.port}${route.hostname.slice(route.sandbox.length)}`,
          })),
          route,
        )
      )
    const pending = this.pending.get(route.sandbox)
    const destination = awakeDestination ?? route.destination
    if (
      pending?.key === key &&
      pending.revision === revision &&
      pending.destination === destination
    )
      return pending.work
    const work: Promise<Port[]> = Promise.resolve()
      .then(async () => {
        const response = await fetch(`http://${destination}/_hermitbox/ports`, {
          headers: {
            ...this.tracing.headers(),
            authorization: `Bearer ${capability}`,
          },
          signal: AbortSignal.timeout(5 * SECOND_MS),
          redirect: 'manual',
        })
        if (!response.ok) return []
        const body = (await response.json()) as {
          ports: Port[]
          revision?: number
        }
        const ports = this.validPorts(body.ports, route)
        const received = body.revision ?? 0
        if (
          this.pending.get(route.sandbox)?.work !== work ||
          !this.currentPortRoute(route) ||
          received < revision
        )
          return []
        const current = this.ports.get(route.sandbox)
        if (current?.key === key && current.revision > received)
          return current.ports
        this.ports.set(route.sandbox, { key, ports, revision: received })
        return ports
      })
      .finally(() => {
        if (this.pending.get(route.sandbox)?.work === work)
          this.pending.delete(route.sandbox)
      })
    this.pending.set(route.sandbox, { key, revision, destination, work })
    return work
  }
  /** The held route and spare endpoint an exposed port forwards to, or why there is none. */
  private async portForward(
    route: EdgeRoute,
    exposedPort: number,
  ): Promise<{ route: EdgeRoute; destination: string } | Response> {
    const held = this.table.held.get(route.id)
    if (
      !held?.agent ||
      held.epoch !== route.epoch ||
      held.agent.manifest.publicKey !== route.agent?.manifest.publicKey
    )
      return new Response('Sandbox placement changed', {
        status: StatusCodes.CONFLICT,
      })
    const port = (await this.exposed(held)).find(
      (port) => port.port === exposedPort,
    )
    if (!port || !this.currentPortRoute(held))
      return new Response('Port is not exposed', {
        status: StatusCodes.NOT_FOUND,
      })
    const spare = held.agent.manifest.spares.find(
      (spare) => spare.port === port.slot,
    )
    const destination = spare?.endpoints[0] ?? ''
    if (!destination)
      return new Response('No spare destination', {
        status: StatusCodes.SERVICE_UNAVAILABLE,
      })
    return { route: held, destination }
  }
  private validPorts(value: unknown, route: EdgeRoute): Port[] {
    if (!Array.isArray(value)) return []
    return value.filter(
      (port): port is Port =>
        port &&
        typeof port.port === 'number' &&
        typeof port.slot === 'number' &&
        route.agent?.manifest.spares.some((spare) => spare.port === port.slot),
    )
  }

  private async ready(destination: string, token: string, signal: AbortSignal) {
    let last = 'no response'
    while (!signal.aborted) {
      try {
        const response = await fetch(
          `http://${destination}/_hermitbox/health`,
          {
            headers: {
              ...this.tracing.headers(),
              authorization: `Bearer ${token}`,
            },
            signal,
            redirect: 'manual',
          },
        )
        last = String(response.status)
        await response.body?.cancel()
        if (response.ok) return
      } catch (error) {
        last = error instanceof Error ? error.name : 'transport failure'
        if (signal.aborted) break
      }
      await Bun.sleep(SECOND_MS / 100)
    }
    throw new ReadinessFailure(last)
  }

  private forwardedHeaders(incoming: Headers) {
    const headers = new Headers(incoming)
    const child = this.tracing.headers()
    for (const name of ['traceparent', 'tracestate']) {
      if (child[name]) headers.set(name, child[name])
      else headers.delete(name)
    }
    return headers
  }

  private relayFailure(error: Error) {
    console.error('Agent relay failed', {
      traceId: this.tracing.traceId,
      kind: error instanceof ReadinessFailure ? error.last : error.name,
      code:
        'code' in error && /^[A-Z_]+$/.test(String(error.code))
          ? error.code
          : undefined,
      frames: error.stack?.split('\n').slice(1, 4),
    })
    return new Response('Agent unavailable', {
      status: StatusCodes.BAD_GATEWAY,
    })
  }

  async fetch(
    request: Request,
    server?: ReturnType<typeof Bun.serve<SocketState>>,
  ): Promise<Response | undefined> {
    return this.tracing.inbound(request, async (span) => {
      let response: Response | undefined
      try {
        response = await this.relay(request, server)
      } catch (error) {
        response = this.relayFailure(
          error instanceof Error ? error : new Error('Relay failed'),
        )
      }
      recordHttpResult(
        span,
        METHODS.includes(request.method) ? request.method : 'OTHER',
        'edge relay',
        response?.status ?? StatusCodes.SWITCHING_PROTOCOLS,
      )
      const parent = this.tracing.headers().traceparent
      if (parent && response) response.headers.set('traceparent', parent)
      return response
    })
  }

  private async relay(
    request: Request,
    server?: ReturnType<typeof Bun.serve<SocketState>>,
    earlier?: { signal: AbortSignal; woke: boolean },
  ): Promise<Response | undefined> {
    const url = new URL(request.url),
      host = (request.headers.get('host') ?? url.host).split(':')[0] as string
    const route = this.match(host, url.pathname)
    if (!route?.agent) {
      if (
        this.control &&
        (url.pathname === '/' ||
          url.pathname === WELCOME_DETAILS_PATH ||
          /^\/v1\//.test(url.pathname) ||
          url.pathname === '/healthz')
      ) {
        const headers = this.forwardedHeaders(request.headers)
        for (const name of [
          'host',
          'connection',
          'transfer-encoding',
          'content-length',
        ])
          headers.delete(name)
        const response = await fetch(
          `${this.control}${url.pathname}${url.search}`,
          {
            method: request.method,
            headers,
            body: ['GET', 'HEAD'].includes(request.method)
              ? undefined
              : request.body,
            signal: request.signal,
            redirect: 'manual',
            decompress: false,
          },
        )
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders(response.headers),
        })
      }
      return new Response('No such sandbox route', {
        status: StatusCodes.NOT_FOUND,
      })
    }
    const publicAlias = new RegExp(
      `^/sandboxes/${route.sandbox}/ports/(\\d+)(/|$)`,
    ).exec(url.pathname)
    const exposedPort = publicAlias
      ? Number(publicAlias[1])
      : this.portFromHost(host, route)
    const alias = `/sandboxes/${route.sandbox}`
    const prefix = publicAlias ? `${alias}/ports/${publicAlias[1]}` : alias
    const sharedOrigin = url.pathname.startsWith(alias)
    const path = url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length) || '/'
      : url.pathname
    const token = requestToken(request)
    const claims = sandboxToken(token, route)
    if (
      exposedPort === undefined &&
      claims?.scope !== 'sandbox' &&
      !fileToken(claims, request, path)
    )
      return new Response('Sandbox token refused', {
        status: StatusCodes.UNAUTHORIZED,
      })
    const ssh =
      exposedPort === undefined
        ? /^\/_hermitbox\/ssh\/([^/]+)\/connect$/.exec(path)
        : null
    const lease = ssh
      ? this.table.held.get(`${route.sandbox}:ssh-${ssh[1]}`)
      : undefined
    if (
      ssh &&
      (!lease?.ssh ||
        lease.ssh.session !== ssh[1] ||
        lease.epoch !== route.epoch)
    )
      return new Response('SSH lease unavailable', { status: StatusCodes.GONE })
    let destination = route.destination
    let forwardingRoute = route
    if (exposedPort !== undefined && route.state) {
      const ports = await this.exposed(route)
      if (
        !this.currentPortRoute(route) ||
        !ports.some((port) => port.port === exposedPort)
      )
        return new Response('Port is not exposed', {
          status: StatusCodes.NOT_FOUND,
        })
    }
    const signal =
      earlier?.signal ??
      AbortSignal.any([request.signal, AbortSignal.timeout(this.holdMs)])
    const woke = Boolean(earlier?.woke || route.state)
    if (route.state) {
      const ready = await this.hold.ready(route, signal)
      if (exposedPort === undefined) destination = ready.destination
      // A new placement needs a new token and spare map, rather than forwarding a stale capability.
      if (ready.epoch !== route.epoch)
        return new Response('Sandbox placement changed', {
          status: StatusCodes.CONFLICT,
        })
      // Application and file credentials do not authorize agent health checks.
      const health =
        routeCapability(route) ??
        (exposedPort === undefined && claims?.scope === 'sandbox'
          ? token
          : undefined)
      if (health) await this.ready(ready.destination, health, signal)
    }
    if (exposedPort !== undefined) {
      const forward = await this.portForward(route, exposedPort)
      if (forward instanceof Response) return forward
      forwardingRoute = forward.route
      destination = forward.destination
    }
    const headers = this.forwardedHeaders(request.headers)
    for (const name of [
      'host',
      'connection',
      'transfer-encoding',
      'content-length',
    ])
      headers.delete(name)
    if (exposedPort === undefined && token)
      headers.set('authorization', `Bearer ${token}`)
    if (exposedPort !== undefined) {
      headers.set(
        nodeSchema['x-hermitbox-agent'].forwardHeader,
        String(exposedPort),
      )
      // Each HTTP connection gets one verified target preface, removed by the agent.
      // Disable pooling here so a later request cannot pass that private header to the app.
      headers.set('connection', 'close')
      headers.set('host', request.headers.get('host') ?? url.host)
    }
    const target = `http://${destination}${path}${url.search}`
    this.activity(forwardingRoute)
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      if (!server)
        return new Response('Websocket upgrade unavailable', {
          status: StatusCodes.BAD_REQUEST,
        })
      return this.websocket(
        request,
        server,
        target,
        lease ?? forwardingRoute,
        exposedPort === undefined ? token : undefined,
        exposedPort,
      )
    }
    const cancelled = new AbortController()
    const untrack = this.table.track(
      forwardingRoute,
      forwardingRoute.destination,
      forwardingRoute.epoch,
      () => cancelled.abort(),
    )
    let response: Response
    const bodiless = ['GET', 'HEAD'].includes(request.method)
    try {
      for (;;) {
        try {
          response = await fetch(target, {
            method: request.method,
            headers,
            body: bodiless ? undefined : request.body,
            signal: AbortSignal.any([request.signal, cancelled.signal]),
            redirect: 'manual',
            decompress: false,
          })
          break
        } catch (error) {
          const preview =
            exposedPort !== undefined && bodiless && !signal.aborted
          // A route update for this sandbox ended the request before any answer: it went to
          // sleep after the edge last read its route (a paused app holds the connection
          // silently), or a wake changed its route. A request without a body starts again on
          // the route held now, which wakes the sandbox if it sleeps, within the first hold.
          if (preview && cancelled.signal.aborted && !request.signal.aborted) {
            untrack()
            return this.relay(request, server, { signal, woke })
          }
          // A sandbox this request woke can answer before its app listens again, and the agent
          // closes a forward the app refuses. A request without a body waits for the app, within
          // the same hold as the wake.
          if (!(woke && preview) || !isConnectionDrop(error)) throw error
          await Bun.sleep(SECOND_MS / 10)
        }
      }
    } catch (error) {
      untrack()
      throw error
    }
    const refreshPorts =
      (request.method === 'POST' &&
        (path === '/_hermitbox/ports' ||
          path === '/_hermitbox/browser' ||
          path === '/_hermitbox/desktop' ||
          // MCP multiplexes port changes with other calls on the same endpoint.
          (path === '/_hermitbox/mcp' &&
            response.status === StatusCodes.OK))) ||
      (request.method === 'DELETE' && /^\/_hermitbox\/ports\/[^/]+$/.test(path))
    if (
      exposedPort === undefined &&
      token &&
      claims?.scope === 'sandbox' &&
      response.ok &&
      refreshPorts &&
      this.currentPortRoute(route)
    ) {
      this.ports.delete(route.sandbox)
      this.pending.delete(route.sandbox)
      // Read the complete assignment after mutation. Merging a POST response can resurrect
      // another slot concurrently removed by unexpose.
      try {
        // A usable route capability lets the next lookup refresh after an MCP call.
        if (path !== '/_hermitbox/mcp' || !routeCapability(route))
          await this.exposed(route, {
            awakeDestination: destination,
            sandboxCapability: token,
          })
      } catch {
        // The agent already accepted the change. The optional refresh cannot undo it.
      }
    }
    if (!response.body) {
      untrack()
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders(response.headers, { sharedOrigin }),
      })
    }
    const reader = response.body.getReader()
    return new Response(
      new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            const part = await reader.read()
            if (part.done) {
              untrack()
              controller.close()
            } else controller.enqueue(part.value)
          } catch (error) {
            untrack()
            controller.error(error)
          }
        },
        cancel: async () => {
          untrack()
          await reader.cancel()
        },
      }),
      {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders(response.headers, { sharedOrigin }),
      },
    )
  }

  private async websocket(
    request: Request,
    server: ReturnType<typeof Bun.serve<SocketState>>,
    target: string,
    route: EdgeRoute,
    token?: string,
    targetPort?: number,
  ) {
    const protocols = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith('hermitbox-token.'))
    const headers = Object.fromEntries(
      [...this.forwardedHeaders(request.headers)].filter(
        ([name]) =>
          !['host', 'connection', 'upgrade', 'content-length'].includes(name) &&
          !name.startsWith('sec-websocket-'),
      ),
    )
    if (token) headers.authorization = `Bearer ${token}`
    if (targetPort !== undefined) {
      headers[nodeSchema['x-hermitbox-agent'].forwardHeader] =
        String(targetPort)
      // Exposed apps compare the browser Origin to the same public Host they receive on HTTP.
      headers.host = request.headers.get('host') ?? new URL(request.url).host
    }
    const upstream = new WebSocket(target.replace(/^http:/, 'ws:'), protocols, {
      headers,
      perMessageDeflate: false,
    })
    upstream.binaryType = 'arraybuffer'
    const data: SocketState = {
      upstream,
      close: () => undefined,
      pending: [],
      pendingBytes: 0,
    }
    let release: () => void = () => undefined
    upstream.addEventListener('message', (event) => {
      const message = event.data as string | ArrayBuffer
      if (data.peer) {
        const sent = data.peer.send(message)
        if (sent === -1) upstream.pause()
        if (sent === 0) {
          upstream.close()
          data.peer.close()
        }
      } else {
        data.pendingBytes +=
          typeof message === 'string'
            ? Buffer.byteLength(message)
            : message.byteLength
        if (data.pendingBytes > 1024 * 1024) {
          upstream.close()
          release()
          return
        }
        data.pending.push(message)
      }
    })
    upstream.addEventListener('close', () => {
      data.peer?.close()
      release()
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        upstream.close()
        reject(new Error('Agent websocket timeout'))
      }, this.holdMs)
      upstream.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
      upstream.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new Error('Agent websocket failed'))
        },
        { once: true },
      )
    })
    release = this.table.track(route, route.destination, route.epoch, () => {
      upstream.close()
      data.peer?.close()
    })
    data.close = release
    if (upstream.readyState !== WebSocket.OPEN) {
      release()
      return new Response('Route changed', { status: StatusCodes.CONFLICT })
    }
    const parent = this.tracing.headers().traceparent
    const upgraded = server.upgrade(request, {
      data,
      headers: {
        ...(parent ? { traceparent: parent } : {}),
        ...(upstream.protocol
          ? { 'sec-websocket-protocol': upstream.protocol }
          : {}),
      },
    })
    if (!upgraded) {
      upstream.close()
      release()
      return new Response('Upgrade refused', {
        status: StatusCodes.BAD_REQUEST,
      })
    }
    return undefined
  }
}

/** The connection to an agent dropped or was refused, as when nothing yet listens behind it. */
function isConnectionDrop(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : ''
  return ['ECONNRESET', 'ECONNREFUSED'].includes(code)
}
