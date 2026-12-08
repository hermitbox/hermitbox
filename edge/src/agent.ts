// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Compose route polling, TCP fronts and activity reporting. Only TLS, HTTP headers and raw bytes reach this service. */

import { readFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import {
  EDGE_FEATURES_HEADER,
  EDGE_ID_HEADER,
  HTTP_FRONT_PORT,
  HTTP_ONLY_FEATURE,
  SSH_TCP_FEATURE,
  SSH_WEBSOCKET_FEATURE,
  TLS_FRONT_PORT,
} from '../../control/src/edge-headers.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  MANAGED_API_SOCKET,
  MANAGED_API_TLS_SOCKET,
} from '../../control/src/managed-api.ts'
import { ServiceTracing } from '../../control/src/service-tracing.ts'
import { type EdgeConfig, edgeConfig } from './config.ts'
import { front } from './front.ts'
import { Hold } from './hold.ts'
import { Gate } from './limits.ts'
import { Metrics } from './metrics.ts'
import { RoutesPoll } from './poll.ts'
import { RouteTable } from './routes.ts'
import { SandboxProxy } from './sandbox-proxy.ts'
import type { EdgeRoute, WakeResult } from './wire.ts'
export async function startEdge(config: EdgeConfig = edgeConfig()) {
  const metrics = new Metrics(),
    table = new RouteTable(() => metrics.count('stale_closes_total')),
    gate = new Gate(config.limits)
  const abort = new AbortController(),
    listeners = new Map<string, Awaited<ReturnType<typeof front>>>()
  const sessions = new Map<string, EdgeRoute>()
  const connecting = new Map<string, Promise<unknown>>()
  const tracing = new ServiceTracing('hermitbox-edge', config.tracesEndpoint)
  const send = async (
    path: string,
    body: unknown,
    signal: AbortSignal = abort.signal,
  ) => {
    const r = await fetch(
      `${config.control.replace(/\/$/, '')}/edge/v1${path}`,
      {
        method: 'POST',
        headers: {
          ...tracing.headers(),
          authorization: `Bearer ${config.token}`,
          [EDGE_ID_HEADER]: config.id,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(config.requestMs),
        ]),
      },
    )
    if (!r.ok) throw new Error('Edge report refused')
    return r
  }
  const report = (
    id: string,
    route: EdgeRoute,
    event: 'connect' | 'disconnect',
    bytes?: { bytesUp: number; bytesDown: number },
  ) => {
    if (event === 'disconnect' || !sessions.has(id))
      void send('/visits', {
        reports: [{ sandbox: route.sandbox, event, ...bytes }],
      }).catch(() => metrics.count('report_failures_total'))
    if (event === 'connect') sessions.set(id, route)
    else sessions.delete(id)
    // A disconnect sent beside its connect can reach control first and leave the session behind.
    const connected = event === 'disconnect' ? connecting.get(id) : undefined
    connecting.delete(id)
    const reported = (connected ?? Promise.resolve())
      .then(() =>
        send('/sessions', {
          id,
          sandbox: route.sandbox,
          epoch: route.epoch,
          event,
        }),
      )
      .catch(() => metrics.count('report_failures_total'))
    if (event === 'connect') connecting.set(id, reported)
    if (
      event === 'disconnect' &&
      ![...sessions.values()].some((r) => r.sandbox === route.sandbox)
    )
      void reported
        .then(() => send('/idle', { sandbox: route.sandbox }))
        .catch(() => metrics.count('report_failures_total'))
  }
  const hold = new Hold(async (route, signal) => {
    const r = await send('/wake', { route }, signal)
    const result = (await r.json()) as WakeResult
    metrics.count('wake_answers_total', result.outcome)
    return result
  })
  const apiTls = config.managedApiTls
    ? {
        hostname: new URL(config.publicOrigin as string).hostname,
        socket: MANAGED_API_TLS_SOCKET,
      }
    : undefined
  const agents = new SandboxProxy(
    table,
    hold,
    config.holdMs,
    undefined,
    tracing,
  )
  if (apiTls) agents.enableManagedApi(MANAGED_API_SOCKET)
  if (config.publicOrigin) agents.useControl(config.control)
  if (config.agentTlsCert && config.agentTlsKey) {
    const [cert, key] = await Promise.all([
      readFile(config.agentTlsCert, 'utf8'),
      readFile(config.agentTlsKey, 'utf8'),
    ])
    agents.enableTls({ cert, key })
  }
  const ensure = async (
    kind: EdgeRoute['front'],
    logicalPort: number,
    listenPort: number,
  ) => {
    const key = `${kind}:${logicalPort}`
    if (listeners.has(key)) return
    listeners.set(
      key,
      await front({
        host: config.host,
        port: listenPort,
        routePort: logicalPort,
        kind,
        agents,
        table,
        gate,
        hold,
        holdMs: config.holdMs,
        greetingMs: config.greetingMs,
        bufferBytes: config.bufferBytes,
        metrics,
        session: report,
        ...(kind === 'http' ||
        (kind === 'tls' && logicalPort === TLS_FRONT_PORT)
          ? { apiTls }
          : {}),
        ...(kind === 'http' && config.publicOrigin && !apiTls
          ? {
              control: {
                destination: agents.destination() as string,
                paths: /^\//,
                hostname: new URL(config.publicOrigin).hostname,
              },
            }
          : {}),
      }),
    )
  }
  const poll = new RoutesPoll(
    async (headers) =>
      fetch(`${config.control.replace(/\/$/, '')}/edge/v1/routes`, {
        headers: {
          authorization: `Bearer ${config.token}`,
          [EDGE_ID_HEADER]: config.id,
          [EDGE_FEATURES_HEADER]: [
            'agent',
            SSH_WEBSOCKET_FEATURE,
            config.httpOnly ? HTTP_ONLY_FEATURE : SSH_TCP_FEATURE,
          ].join(','),
          ...headers,
        },
        signal: AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(config.requestMs),
        ]),
      }),
    async (list) => {
      table.apply(list)
      await ensure('http', HTTP_FRONT_PORT, config.httpPort)
      if (!config.httpOnly) await ensure('tls', TLS_FRONT_PORT, config.tlsPort)
      for (const route of list.routes)
        if (
          !config.httpOnly &&
          (route.front === 'port' ||
            (route.front === 'tls' && route.publicPort !== TLS_FRONT_PORT))
        )
          await ensure(route.front, route.publicPort, route.publicPort)
      metrics.routes = table.held.size
      return true
    },
  )
  const pollOnce = async (waitMs = 0) => {
    try {
      if (await poll.sync(waitMs)) await poll.sync(waitMs)
      metrics.version = poll.version
    } catch {
      metrics.count('poll_failures_total')
    }
    for (const [key, count] of gate.sweep())
      metrics.count('refusals_total', key.split(' ')[0], count)
  }
  await pollOnce()
  // A control plane that holds an ask until the list changes answers within a second, so the
  // next ask goes at once and a change reaches the edge as it happens. Any other answer, a
  // failure included, keeps asks a second apart, as an older control plane needs.
  const asking = (async () => {
    while (!abort.signal.aborted) {
      const asked = Date.now()
      await pollOnce(SECOND_MS)
      if (!poll.waited)
        await pause(Math.max(0, asked + SECOND_MS - Date.now()), undefined, {
          signal: abort.signal,
        }).catch(() => undefined)
    }
  })().catch((error) =>
    console.error(
      'Edge poll loop failed',
      error instanceof Error ? error.name : 'error',
    ),
  )
  const refresh = setInterval(() => {
    for (const [id, route] of sessions) report(id, route, 'connect')
  }, MINUTE_MS / 2)
  const status = Bun.serve({
    hostname: config.metricsHost,
    port: config.metricsPort,
    fetch: (r) =>
      new URL(r.url).pathname === '/metrics'
        ? new Response(
            metrics.render() +
              `hermitbox_edge_version_lag ${poll.current() ? 0 : 1}\n`,
          )
        : new Response(null, { status: StatusCodes.NOT_FOUND }),
  })
  return {
    agents,
    gate,
    hold,
    table,
    metrics,
    poll,
    listeners,
    status,
    stop: async () => {
      clearInterval(refresh)
      abort.abort()
      await asking
      status.stop(true)
      agents.close()
      for (const c of table.connections) c.close()
      await Promise.all(
        [...listeners.values()].map(
          (server) =>
            new Promise<void>((resolve) => {
              server.closeClients()
              server.close(() => resolve())
            }),
        ),
      )
      await tracing.close()
    },
  }
}
if (import.meta.main && process.argv[2] === '--version') {
  console.log(`hermitbox-edge ${HERMITBOX_VERSION}`)
  process.exit(0)
}
if (import.meta.main) {
  const edge = await startEdge()
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      void edge.stop().then(
        () => process.exit(0),
        (error) => {
          console.error(
            'Edge stop failed',
            error instanceof Error ? error.name : 'error',
          )
          process.exit(1)
        },
      )
    })
}
