// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Compose route polling, TCP fronts and activity reporting. Only TLS, HTTP headers and raw bytes reach this service. */

import { readFile } from 'node:fs/promises'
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
  const reportChains = new Map<string, Promise<void>>()
  const enqueueReport = (sandbox: string, task: () => Promise<void>) => {
    const previous = reportChains.get(sandbox) ?? Promise.resolve()
    const next = previous.then(task, task)
    const tracked = next.finally(() => {
      if (reportChains.get(sandbox) === tracked) reportChains.delete(sandbox)
    })
    reportChains.set(sandbox, tracked)
  }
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
    const firstConnect = event === 'connect' && !sessions.has(id)
    if (event === 'connect') sessions.set(id, route)
    else sessions.delete(id)
    const becameIdle =
      event === 'disconnect' &&
      ![...sessions.values()].some((r) => r.sandbox === route.sandbox)
    enqueueReport(route.sandbox, async () => {
      if (event === 'connect' && !firstConnect && !sessions.has(id)) return
      if (event === 'disconnect' || firstConnect)
        await send('/visits', {
          reports: [{ sandbox: route.sandbox, event, ...bytes }],
        }).catch(() => metrics.count('report_failures_total'))
      await send('/sessions', {
        id,
        sandbox: route.sandbox,
        epoch: route.epoch,
        event,
      }).catch(() => metrics.count('report_failures_total'))
      if (
        becameIdle &&
        ![...sessions.values()].some((r) => r.sandbox === route.sandbox)
      )
        await send('/idle', { sandbox: route.sandbox }).catch(() =>
          metrics.count('report_failures_total'),
        )
    })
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
  const pollOnce = async () => {
    try {
      if (await poll.sync()) await poll.sync()
      metrics.version = poll.version
    } catch {
      metrics.count('poll_failures_total')
    }
    for (const [key, count] of gate.sweep())
      metrics.count('refusals_total', key.split(' ')[0], count)
  }
  await pollOnce()
  let polling = false
  const timer = setInterval(() => {
    if (polling) return
    polling = true
    void pollOnce()
      .catch((error) =>
        console.error(
          'Edge poll loop failed',
          error instanceof Error ? error.name : 'error',
        ),
      )
      .finally(() => {
        polling = false
      })
  }, SECOND_MS)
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
      clearInterval(timer)
      clearInterval(refresh)
      abort.abort()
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
