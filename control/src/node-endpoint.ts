// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Where nodes reach the control plane (hermitboxd's docs/reference/protocol.md, "The control plane's
 * endpoint"): HTTPS with the fleet CA's certificate, on the deployment's private network.
 *
 * - `POST /fleet/v1/enroll`: a one-time token and a CSR, with no client certificate yet.
 * - `POST /fleet/v1/nodes/:id/heartbeat` and `…/renew`: the node's current client certificate,
 *   verified against the fleet CA, for exactly that node's name, and pinned in the registry.
 * - `GET /fleet/v1/ca.pem`, `…/join.sh`, `…/hermitboxd` and `…/blocklyd.sha256`: what a host
 *   fetches to join, before it has anything (join-routes.ts). An enrolled node upgrades from the
 *   same `…/hermitboxd` when a heartbeat's answer offers it (registry/upgrades.ts), or when its
 *   `hermitboxd upgrade` asks for `…/blocklyd.json`.
 */

import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { hostname } from 'node:os'
import { createServer as createTlsServer, type TLSSocket } from 'node:tls'
import { getRequestListener, type HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { StatusCodes } from 'http-status-codes'
import nodeSchema from '../../openapi/node-writes.openapi.json' with {
  type: 'json',
}
import {
  CaTrustSet,
  endpointName,
  type FleetCa,
  isClientCertFor,
  nodeName,
} from './ca.ts'
import type { Db } from './database.ts'
import { DAY_MS, MAX_TIMEOUT_MS, SECOND_MS } from './durations.ts'
import { hermitboxdRelease, joinRoutes } from './join-routes.ts'
import {
  endpointSeen,
  enroll,
  heartbeat,
  Refused,
  type RegistryOptions,
  renew,
} from './registry.ts'
import { FLEET_TLS } from './tls.ts'
import type {
  EnrollRequest,
  HeartbeatRequest,
  RenewRequest,
  UpgradeOffer,
} from './wire.ts'

export interface NodeEndpointOptions {
  db: Db
  ca: FleetCa
  caTrust?: CaTrustSet
  registry: RegistryOptions
  listen: { host: string; port: number }
  /** The names and addresses nodes dial the endpoint by, for its certificate. */
  names: { dns: readonly string[]; ips: readonly string[] }
  /** The static hermitboxd hosts download as they join (HERMITBOX_HERMITBOXD_BIN). */
  hermitboxdBin: string
  agentBin?: string
  bootstrapSignatureFile?: string
  /** Offer that hermitboxd to nodes running an older one (HERMITBOX_UPGRADES). */
  upgrades: boolean
}

/** How long the endpoint's own certificate lasts; a fresh one replaces it every day. */
const ENDPOINT_CERT_DAYS = 7
const PRESENCE_MS = 5 * SECOND_MS
const MAX_BODY = nodeSchema['x-hermitbox-fleet'].maxRequestBytes

export interface EndpointStats {
  heartbeats: number
  refused: number
  /** The slowest heartbeat since the process started, and the running mean, in milliseconds. */
  maxMs: number
  meanMs: number
}

type Env = { Bindings: HttpBindings }

/** The verified client certificate on this request's connection, if it is the node's own. */
function peerOf(
  incoming: HttpBindings['incoming'],
  nodeId: string,
  deployment: string,
  caTrust: CaTrustSet,
): { sha256: string; issuedByCurrentCa: boolean } {
  const socket = incoming.socket as TLSSocket
  if (!socket.authorized)
    throw new Refused(
      StatusCodes.UNAUTHORIZED,
      'certificate_required',
      'a client certificate from the fleet CA is required',
    )
  const peer = socket.getPeerCertificate(true)
  if (!peer?.raw)
    throw new Refused(
      StatusCodes.UNAUTHORIZED,
      'certificate_required',
      'a client certificate is required',
    )
  if (!caTrust.isTrustedIssuer(peer.raw))
    throw new Refused(
      StatusCodes.UNAUTHORIZED,
      'certificate_required',
      'a client certificate from an active fleet CA is required',
    )
  if (!isClientCertFor(peer.raw, nodeName(nodeId, deployment)))
    throw new Refused(
      StatusCodes.FORBIDDEN,
      'wrong_identity',
      'the certificate is not this node’s client certificate',
    )
  return {
    sha256: createHash('sha256').update(peer.raw).digest('hex'),
    issuedByCurrentCa: caTrust.issuedByIssuing(peer.raw),
  }
}

export async function startNodeEndpoint(options: NodeEndpointOptions): Promise<{
  stop: () => Promise<void>
  stats: () => EndpointStats
  release: UpgradeOffer | null
}> {
  const { db, ca } = options
  const caTrust = options.caTrust ?? CaTrustSet.from(ca)
  // `hermitboxd upgrade` asks for it whether or not the rollout offers it.
  const hermitboxd = await hermitboxdRelease(options.hermitboxdBin)
  const release = options.upgrades ? hermitboxd : null
  const registry = { ...options.registry, release }
  const stats = { heartbeats: 0, refused: 0, maxMs: 0, totalMs: 0 }
  const app = new Hono<Env>()
  app.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY,
      onError: (c) =>
        c.json(
          { error: { code: 'too_large', message: 'the body is too large' } },
          StatusCodes.REQUEST_TOO_LONG,
        ),
    }),
  )
  app.onError((error, c) => {
    if (error instanceof Refused) {
      stats.refused++
      return c.json(
        { error: { code: error.code, message: error.message } },
        error.status as ContentfulStatusCode,
      )
    }
    console.error('fleet: node endpoint failed', error)
    return c.json(
      {
        error: {
          code: 'internal',
          message: 'the control plane failed; try again',
        },
      },
      StatusCodes.INTERNAL_SERVER_ERROR,
    )
  })
  const body = async <T>(c: {
    req: { json: () => Promise<unknown> }
  }): Promise<T> => {
    try {
      return (await c.req.json()) as T
    } catch {
      throw new Refused(
        StatusCodes.BAD_REQUEST,
        'invalid_json',
        'the body is not JSON',
      )
    }
  }

  app.route(
    '/',
    joinRoutes({
      caPem: () => caTrust.bundlePem(),
      hermitboxdBin: options.hermitboxdBin,
      agentBin: options.agentBin,
      bootstrapSignatureFile: options.bootstrapSignatureFile,
      release: hermitboxd,
    }),
  )

  app.post('/fleet/v1/enroll', async (c) =>
    c.json(
      await enroll(
        db,
        ca,
        registry,
        await body<EnrollRequest>(c),
        caTrust.bundlePem(),
      ),
    ),
  )

  app.post('/fleet/v1/nodes/:id/heartbeat', async (c) => {
    const started = performance.now()
    const id = c.req.param('id')
    const peer = peerOf(c.env.incoming, id, registry.deployment, caTrust)
    const answer = await heartbeat(
      db,
      registry,
      id,
      peer.sha256,
      await body<HeartbeatRequest>(c),
      {
        issuedByCurrentCa: peer.issuedByCurrentCa,
        expectedCaSha256: caTrust.bundleSha256(),
      },
    )
    const ms = performance.now() - started
    stats.heartbeats++
    stats.totalMs += ms
    stats.maxMs = Math.max(stats.maxMs, ms)
    return c.json(answer)
  })

  app.post('/fleet/v1/nodes/:id/renew', async (c) => {
    const id = c.req.param('id')
    const peer = peerOf(c.env.incoming, id, registry.deployment, caTrust)
    return c.json(
      await renew(
        db,
        ca,
        registry,
        id,
        peer.sha256,
        await body<RenewRequest>(c),
        caTrust.bundlePem(),
      ),
    )
  })

  const identity = () =>
    ca.identity(
      endpointName(registry.deployment),
      'server',
      ENDPOINT_CERT_DAYS,
      {
        dns: options.names.dns,
        ips: options.names.ips,
      },
    )
  let currentIdentity = await identity()
  const connections = new Set<TLSSocket>()
  const http = createHttpServer(
    getRequestListener(app.fetch, { overrideGlobalObjects: false }),
  )
  // Bun's HTTPS compatibility socket omits peer-certificate access. A real TLS socket
  // handed to the HTTP parser preserves CA verification and the node's certificate identity.
  const server = createTlsServer(
    {
      key: currentIdentity.keyPem,
      cert: currentIdentity.certPem,
      ca: caTrust.trustedPems(),
      // Enrollment has no client certificate yet; heartbeats check theirs themselves.
      requestCert: true,
      rejectUnauthorized: false,
      ...FLEET_TLS,
    },
    (socket) => {
      connections.add(socket)
      socket.once('close', () => connections.delete(socket))
      http.emit('connection', socket)
    },
  )
  server.listen(options.listen.port, options.listen.host)
  // listen() returns before the port is bound. Whoever is told the endpoint listens may dial it at
  // once (a node joining right after a restart), and a port that can't be bound fails the start.
  if (!server.listening) await once(server, 'listening')
  const refreshContext = () => {
    server.setSecureContext({
      key: currentIdentity.keyPem,
      cert: currentIdentity.certPem,
      ca: caTrust.trustedPems(),
      ...FLEET_TLS,
    })
    for (const socket of connections) {
      const peer = socket.getPeerCertificate(true)
      if (peer?.raw && !caTrust.isTrustedIssuer(peer.raw)) socket.destroy()
    }
  }
  const renewal = setInterval(() => {
    identity()
      .then((next) => {
        currentIdentity = next
        refreshContext()
      })
      .catch((error) =>
        console.error('fleet: the node endpoint kept its certificate', error),
      )
  }, DAY_MS)
  renewal.unref()
  let overlapTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleOverlapExpiry = () => {
    const waitMs = caTrust.nextExpiryMs()
    if (waitMs === null) return
    overlapTimer = setTimeout(
      () => {
        refreshContext()
        scheduleOverlapExpiry()
      },
      Math.min(Math.max(waitMs, 1), MAX_TIMEOUT_MS),
    )
    overlapTimer.unref()
  }
  scheduleOverlapExpiry()

  // While this process serves nodes, it says so, so a node's silence is held against it only then.
  const processId = `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`
  const startedAt = new Date()
  const seen = () =>
    endpointSeen(db, processId, startedAt).catch((error) =>
      console.error('fleet: presence not recorded', error),
    )
  await seen()
  const presence = setInterval(seen, PRESENCE_MS)
  presence.unref()

  return {
    release,
    stats: () => ({
      heartbeats: stats.heartbeats,
      refused: stats.refused,
      maxMs: Math.round(stats.maxMs * 10) / 10,
      meanMs:
        stats.heartbeats === 0
          ? 0
          : Math.round((stats.totalMs / stats.heartbeats) * 10) / 10,
    }),
    stop: async () => {
      clearInterval(renewal)
      clearTimeout(overlapTimer)
      clearInterval(presence)
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        for (const socket of connections) socket.destroy()
      })
    },
  }
}
