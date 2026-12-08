// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure HTTP router for Hermitbox's `/healthz` and `/v1/*` control API over
 * `CloudflareContainerBackend`. Handles bearer authentication, idempotency,
 * sandbox creation/forks, lifecycle transitions, scoped HMAC capability tokens,
 * endpoints, logs, snapshots, and explicit refusal error envelopes.
 *
 * This module owns no Durable Object SQLite storage or Worker bindings directly;
 * persistence is supplied through `ControlStore`.
 */

import {
  ContainerBackendError,
  type ContainerStartSpec,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import type { components } from '../../../sdk/typescript/src/generated/api.ts'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import type { CloudflareContainerBackend } from './backend.ts'
import { cloudflareGuaranteesFor } from './capabilities.ts'
import {
  type ControlStore,
  type IdempotentEntry,
  isExpired,
  reapExpiredById,
  reapExpiredSandboxes,
  reconcileRuntimeState,
  requireOwnedSandbox,
  type StoredSandbox,
  type StoredSnapshot,
  withSandboxLock,
} from './control-store.ts'
import {
  encodeBase64,
  sealSecrets,
  signSandboxToken,
  timingSafeEqualText,
  unsealSecrets,
} from './tokens.ts'

export {
  type ControlStore,
  type IdempotentEntry,
  isExpired,
  reapExpiredSandboxes,
  type StoredSandbox,
  type StoredSnapshot,
}

type MakeRequest = components['schemas']['MakeRequest']
type SandboxView = components['schemas']['Sandbox']

const TOKEN_TTL_SECONDS = 300
const HTTP_PORT = 80
const HTTPS_PORT = 443

export type ExtendedMakeRequest = MakeRequest & {
  name?: string
  metadata?: Record<string, unknown>
  autoDelete?: boolean
  localBinds?: ContainerStartSpec['localBinds']
}

export type ControlHttpOptions = {
  apiKey: string
  tokenSecret: string
  project?: string
  backend: CloudflareContainerBackend
  store: ControlStore
  edgeDomain?: string
  publicOrigin?: string
  data?: (sandbox: StoredSandbox, request: Request) => Promise<Response>
}

function jsonError(
  code: string,
  message: string,
  status: number,
  details?: unknown,
): Response {
  return Response.json(
    {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    },
    { status },
  )
}

function mapError(error: unknown): Response {
  if (error instanceof ContainerBackendError) {
    const status =
      error.code === 'not_found'
        ? StatusCodes.NOT_FOUND
        : error.code === 'not_running' || error.code === 'generation_fenced'
          ? StatusCodes.CONFLICT
          : error.code === 'backend_failed'
            ? StatusCodes.BAD_GATEWAY
            : StatusCodes.UNPROCESSABLE_ENTITY
    return jsonError(
      error.code,
      error.message,
      status,
      error.missing || error.remediation
        ? { missing: error.missing, remediation: error.remediation }
        : undefined,
    )
  }
  if (error instanceof SyntaxError) {
    return jsonError(
      'invalid_request',
      'Invalid JSON body',
      StatusCodes.UNPROCESSABLE_ENTITY,
    )
  }
  const message = error instanceof Error ? error.message : 'Request failed'
  return jsonError('internal_error', message, StatusCodes.INTERNAL_SERVER_ERROR)
}

function originFrom(request: Request, options: ControlHttpOptions): string {
  return (options.publicOrigin ?? new URL(request.url).origin).replace(
    /\/$/,
    '',
  )
}

function buildEndpoints(
  record: StoredSandbox,
  origin: string,
  edgeDomain?: string,
): SandboxView['endpoints'] {
  const originUrl = new URL(origin)
  const fallbackPublicPort = Number(
    originUrl.port ||
      (originUrl.protocol === 'https:' ? HTTPS_PORT : HTTP_PORT),
  )
  return (record.spec.ports ?? [])
    .filter((port) => port.audience === 'public')
    .map((port) => {
      if (edgeDomain) {
        const hostname = `${record.id}-${port.port}.${edgeDomain}`
        return {
          name: port.name,
          host: hostname,
          hostname,
          port: port.port,
          publicPort: HTTPS_PORT,
          protocol: port.protocol ?? 'tcp',
        }
      }
      return {
        name: port.name,
        host: `${origin}/_ports/${encodeURIComponent(record.id)}/${port.port}`,
        hostname: originUrl.hostname,
        port: port.port,
        publicPort: fallbackPublicPort,
        protocol: port.protocol ?? 'tcp',
      }
    })
}

function toView(
  record: StoredSandbox,
  origin: string,
  edgeDomain?: string,
): SandboxView {
  return {
    id: record.id,
    project: record.project,
    name: record.name,
    labels: record.labels,
    metadata: record.metadata,
    workdir: record.spec.workdir ?? '/data',
    idle: record.idle,
    autoDelete: record.autoDelete,
    isolation: 'container',
    // A request that named no network runs with the internet, as `cloudflareEgressPolicy` enforces.
    network: record.spec.network ?? 'internet',
    backend: { engine: 'cloudflare', rootless: true },
    guarantees: record.guarantees,
    files: true,
    agent: {
      url: `${origin}/_sandboxes/${encodeURIComponent(record.id)}`,
    },
    state: record.state,
    node: 'cloudflare',
    epoch: record.generation,
    endpoints: buildEndpoints(record, origin, edgeDomain),
    usage: null,
    issues: [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
  }
}

function labelsMatch(
  candidate: Record<string, string> | undefined,
  required: Record<string, string>,
): boolean {
  for (const [key, value] of Object.entries(required)) {
    if (candidate?.[key] !== value) return false
  }
  return true
}

function computeExpiry(nowMs: number, ttlSeconds?: number): string | null {
  return ttlSeconds !== undefined
    ? new Date(nowMs + ttlSeconds * SDK_DEFAULTS.secondMs).toISOString()
    : null
}

async function requestFingerprint(body: ExtendedMakeRequest): Promise<string> {
  const secretEntries = Object.entries(body.secrets ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  const sanitized = {
    ...body,
    secrets: secretEntries.map(([name]) => name),
    secretDigestSource: secretEntries,
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(sanitized)),
  )
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

type CreateOutcome = {
  status: number
  body: unknown
}

type PendingCreate = {
  fingerprint: string
  promise: Promise<CreateOutcome>
}

type StorePendingState = {
  inFlight: Map<string, PendingCreate>
  reservedNames: Set<string>
  epoch: number
}

const storePendingCreates = new WeakMap<object, StorePendingState>()

function getStorePendingState(store: object): StorePendingState {
  let state = storePendingCreates.get(store)
  if (!state) {
    state = { inFlight: new Map(), reservedNames: new Set(), epoch: 0 }
    storePendingCreates.set(store, state)
  }
  return state
}

async function createSandbox(
  project: string,
  body: ExtendedMakeRequest,
  idempotencyKey: string | undefined,
  origin: string,
  options: ControlHttpOptions,
): Promise<Response> {
  if (!idempotencyKey) {
    const res = await executeCreateSandbox(
      project,
      body,
      undefined,
      origin,
      options,
    )
    return Response.json(res.body, { status: res.status })
  }

  const { store } = options
  const fingerprint = await requestFingerprint(body)
  const pendingKey = `${project}:${idempotencyKey}`
  const pendingState = getStorePendingState(store)

  while (true) {
    const epochBefore = pendingState.epoch
    const cached = await store.getIdempotent(project, idempotencyKey)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        return jsonError(
          'idempotency_key_reused',
          'Idempotency-Key reused with different request parameters',
          StatusCodes.UNPROCESSABLE_ENTITY,
        )
      }
      return Response.json(cached.response, { status: StatusCodes.CREATED })
    }

    const pending = pendingState.inFlight.get(pendingKey)
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        return jsonError(
          'idempotency_key_reused',
          'Idempotency-Key reused with different request parameters',
          StatusCodes.UNPROCESSABLE_ENTITY,
        )
      }
      const res = await pending.promise
      return Response.json(res.body, { status: res.status })
    }

    if (pendingState.epoch !== epochBefore) {
      continue
    }

    const promise = executeCreateSandbox(
      project,
      body,
      { key: idempotencyKey, fingerprint },
      origin,
      options,
    )
    pendingState.inFlight.set(pendingKey, { fingerprint, promise })
    try {
      const res = await promise
      return Response.json(res.body, { status: res.status })
    } finally {
      pendingState.inFlight.delete(pendingKey)
      pendingState.epoch += 1
    }
  }
}

function assertSupportedMakeRequest(body: ExtendedMakeRequest): void {
  if (body.mounts?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Public S3 mounts require Cloudflare S3Gateway Worker configuration and are unavailable in plain create requests',
      'mounts',
    )
  }
  if (body.services?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Services (${body.services.join(', ')}) require stack templates and are unavailable on the Cloudflare container backend`,
      'services',
    )
  }
  if ((body as { egressAddresses?: unknown }).egressAddresses) {
    throw new ContainerBackendError(
      'unsupported_egress',
      'Cloudflare Containers filter egress by hostname proxy only and cannot enforce egressAddresses IP/CIDR rules',
      'egressAddresses',
    )
  }
  if (body.packages?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'packages apply only to agentOS wasm sandboxes, not Cloudflare containers',
      'packages',
    )
  }
  if (body.user !== undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Cloudflare Containers cannot override the PID 1 user at startup; set USER in the image Dockerfile or run on a Hermitbox Linux host',
      'user',
    )
  }
  if (body.processes?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Startup process supervision is unavailable on Cloudflare Containers; use entrypoint or box.spawn()/box.run()',
      'processes',
    )
  }
  if (body.template !== undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Stack template "${body.template}" preparation is unavailable on Cloudflare Containers; use a declared container image`,
      'template',
    )
  }
  if (body.storage !== undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Custom persistent storage volumes are unavailable on Cloudflare Containers; container disks are ephemeral with /data R2 snapshots',
      'storage',
    )
  }
  if (body.sparePorts !== undefined && body.sparePorts > 0) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Dynamic sparePorts allocation is unavailable on Cloudflare Containers; declare all exposed ports upfront in ports',
      'sparePorts',
    )
  }
  if (body.restart && body.restart.policy !== 'no') {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Automatic restart policy "${body.restart.policy}" is unavailable on Cloudflare Containers`,
      'restart',
    )
  }
  if (body.autoDelete === true) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'autoDelete is unavailable on Cloudflare Containers because inactivity puts containers to sleep rather than deleting control records',
      'autoDelete',
    )
  }
  if (body.region !== undefined && body.region !== 'default') {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Explicit region "${body.region}" placement is unavailable on Cloudflare Containers`,
      'region',
    )
  }
  if (body.resources?.pidsLimit != null) {
    throw new ContainerBackendError(
      'unsupported_resources',
      'Cloudflare Containers do not allow overriding per-sandbox pidsLimit',
      'pidsLimit',
    )
  }
  if (body.resources?.cpuReservationMillis != null) {
    throw new ContainerBackendError(
      'unsupported_resources',
      'Cloudflare Containers use fixed instance tiers and do not support cpuReservationMillis',
      'cpuReservationMillis',
    )
  }
  for (const port of body.ports ?? []) {
    if (port.protocol === 'udp') {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Cloudflare Containers do not support UDP port "${port.name}" (${port.port})`,
        'ports.protocol',
      )
    }
    if (port.tls === true || (port.front && port.front !== 'http')) {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Port "${port.name}" requests unsupported front/tls mode (${port.front ?? 'tls'}); Cloudflare Containers terminate HTTP(S) only`,
        'ports.front',
      )
    }
    if (port.alias) {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Custom hostname alias "${port.alias}" on port "${port.name}" is unavailable on Cloudflare Containers`,
        'ports.alias',
      )
    }
  }
}

async function executeCreateSandbox(
  project: string,
  body: ExtendedMakeRequest,
  idempotency: { key: string; fingerprint: string } | undefined,
  origin: string,
  options: ControlHttpOptions,
): Promise<CreateOutcome> {
  assertSupportedMakeRequest(body)
  const pendingState = getStorePendingState(options.store)
  const nameKey = body.name ? `${project}:${body.name}` : undefined
  if (nameKey) {
    if (pendingState.reservedNames.has(nameKey)) {
      return {
        status: StatusCodes.CONFLICT,
        body: {
          error: {
            code: 'name_conflict',
            message: `Sandbox name "${body.name}" is already in use`,
          },
        },
      }
    }
    pendingState.reservedNames.add(nameKey)
  }
  try {
    return await performCreateSandbox(
      project,
      body,
      idempotency,
      origin,
      options,
    )
  } finally {
    if (nameKey) pendingState.reservedNames.delete(nameKey)
  }
}

async function performCreateSandbox(
  project: string,
  body: ExtendedMakeRequest,
  idempotency: { key: string; fingerprint: string } | undefined,
  origin: string,
  options: ControlHttpOptions,
): Promise<CreateOutcome> {
  const { store, backend, edgeDomain } = options

  const secretKeys = Object.keys(body.secrets ?? {})

  if (body.name) {
    const existing = await store.findSandboxByName(project, body.name)
    if (existing) {
      const kept = isExpired(existing)
        ? await reapExpiredById(existing.id, store, backend)
        : existing
      if (!kept) {
        await store.syncExpirationAlarm?.()
      } else {
        return {
          status: StatusCodes.CONFLICT,
          body: {
            error: {
              code: 'name_conflict',
              message: `Sandbox name "${body.name}" is already in use`,
            },
          },
        }
      }
    }
  }

  const snapshot = body.snapshot ? await store.getSnapshot(body.snapshot) : null
  if (body.snapshot && (!snapshot || snapshot.project !== project)) {
    throw new ContainerBackendError(
      'not_found',
      `Snapshot ${body.snapshot} not found`,
      body.snapshot,
    )
  }

  const id = crypto.randomUUID()
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const generation = 1
  const storedEnv = {
    ...(snapshot?.spec.env ?? {}),
    ...(body.env ?? {}),
  }

  const storedSpec: StoredSandbox['spec'] = {
    id,
    generation,
    isolation: body.isolation ?? snapshot?.spec.isolation ?? 'container',
    image: body.image ?? snapshot?.spec.image,
    snapshotId: body.snapshot,
    entrypoint: body.entrypoint ?? snapshot?.spec.entrypoint,
    env: Object.keys(storedEnv).length ? storedEnv : undefined,
    workdir: body.workdir ?? snapshot?.spec.workdir ?? '/data',
    ports: body.ports ?? snapshot?.spec.ports,
    network: body.network ?? snapshot?.spec.network,
    egress: body.egress ?? snapshot?.spec.egress,
    resources: body.resources ?? snapshot?.spec.resources,
    units: body.units ?? snapshot?.spec.units,
    idleSeconds: body.idle ?? snapshot?.spec.idleSeconds,
    localBinds: body.localBinds,
    requiredGuarantees: body.require,
    requiredTools: body.requiredTools,
    labels: body.labels,
  }
  const liveSpec: ContainerStartSpec = {
    ...storedSpec,
    ...(storedSpec.network === 'none' && !body.egress
      ? { egress: undefined }
      : {}),
    secrets: secretKeys.length ? { ...body.secrets } : undefined,
  }

  const { policy, image } = await backend.validateAsync(liveSpec)
  const resolvedImageKey = storedSpec.image ?? image.imageKey
  const shouldStart = body.start !== false
  const sealedSecrets = secretKeys.length
    ? await sealSecrets(options.tokenSecret, id, body.secrets ?? {})
    : undefined
  let state: SandboxView['state'] = shouldStart ? 'running' : 'stopped'
  let guarantees = cloudflareGuaranteesFor(policy.hostFirewall)
  let startedContainer = false
  let storedSandbox = false
  try {
    if (shouldStart) {
      startedContainer = true
      const handle = await backend.start(liveSpec)
      state = handle.state
      guarantees = { ...handle.guarantees }
    }
    const savedSpec: StoredSandbox['spec'] = {
      ...storedSpec,
      image: resolvedImageKey,
      ...(shouldStart ? { snapshotId: undefined } : {}),
    }

    const record: StoredSandbox = {
      id,
      project,
      generation,
      name: body.name,
      labels: body.labels,
      metadata: body.metadata,
      autoDelete: body.autoDelete,
      spec: savedSpec,
      sealedSecrets,
      state,
      guarantees,
      idle: body.idle ?? snapshot?.spec.idleSeconds,
      ttl: body.ttl,
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: computeExpiry(nowMs, body.ttl),
    }
    storedSandbox = true
    await store.putSandbox(record)
    await store.syncExpirationAlarm?.()
    const view = toView(record, origin, edgeDomain)
    if (idempotency) {
      await store.putIdempotent(project, idempotency.key, {
        fingerprint: idempotency.fingerprint,
        response: view,
      })
    }
    return { status: StatusCodes.CREATED, body: view }
  } catch (error) {
    if (startedContainer) {
      try {
        await backend.destroy(id, generation)
      } catch {
        // Preserve original creation error on best-effort cleanup.
      }
    }
    if (storedSandbox) {
      try {
        await store.deleteSandbox(id)
        await store.syncExpirationAlarm?.()
      } catch {
        // Preserve original creation error on best-effort cleanup.
      }
    }
    throw error
  }
}

export async function handleControlRequest(
  request: Request,
  options: ControlHttpOptions,
): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()
  const project = options.project ?? 'default'

  if (method === 'GET' && path === '/healthz') {
    return Response.json({ status: 'ok', backend: 'cloudflare' })
  }

  if (!path.startsWith('/v1/')) {
    return jsonError('not_found', 'No such endpoint', StatusCodes.NOT_FOUND)
  }

  if (!options.apiKey) {
    return jsonError(
      'unauthorized',
      'HERMITBOX_API_KEY is not configured on this Worker',
      StatusCodes.UNAUTHORIZED,
    )
  }

  const auth = request.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
  if (!token || !(await timingSafeEqualText(token, options.apiKey))) {
    return jsonError(
      'unauthorized',
      'A valid API key is required',
      StatusCodes.UNAUTHORIZED,
    )
  }

  const origin = originFrom(request, options)
  const { backend, store, edgeDomain } = options

  try {
    if (method === 'GET' && path === '/v1/project') {
      return Response.json({
        id: project,
        state: 'active',
        defaults: { isolation: 'container' },
      })
    }

    if (method === 'POST' && path === '/v1/sandboxes') {
      const body = (await request.json()) as ExtendedMakeRequest
      return await createSandbox(
        project,
        body,
        request.headers.get('idempotency-key') ?? undefined,
        origin,
        options,
      )
    }

    const forkMatch = /^\/v1\/snapshots\/([^/]+)\/sandboxes$/.exec(path)
    if (method === 'POST' && forkMatch) {
      const snapshotId = decodeURIComponent(forkMatch[1] ?? '')
      const body = (await request.json()) as ExtendedMakeRequest
      return await createSandbox(
        project,
        { ...body, snapshot: snapshotId },
        request.headers.get('idempotency-key') ?? undefined,
        origin,
        options,
      )
    }

    if (method === 'GET' && path === '/v1/sandboxes') {
      const nameFilter = url.searchParams.get('name')
      const stateFilter = url.searchParams.get('state')
      const rawLabels = url.searchParams.get('labels')
      const parsedLabels = rawLabels
        ? (JSON.parse(rawLabels) as Record<string, string>)
        : {}
      const records = await store.listSandboxes(project)
      const active: StoredSandbox[] = []
      let reaped = false
      for (const item of records) {
        if (isExpired(item)) {
          const kept = await reapExpiredById(item.id, store, backend)
          reaped = true
          if (kept) active.push(kept)
        } else {
          active.push(item)
        }
      }
      if (reaped) await store.syncExpirationAlarm?.()
      const candidates = active
        .filter((item) => !nameFilter || item.name === nameFilter)
        .filter((item) => labelsMatch(item.labels, parsedLabels))
      const refreshed = (
        await Promise.all(
          candidates.map((item) => reconcileRuntimeState(item, store, backend)),
        )
      ).filter((item): item is StoredSandbox => item !== null)
      const list = refreshed
        .filter((item) => !stateFilter || item.state === stateFilter)
        .map((item) => toView(item, origin, edgeDomain))
      return Response.json({ sandboxes: list })
    }

    const sbMatch =
      /^\/v1\/sandboxes\/([^/]+?)(?:\/(start|stop|sleep|wake|lifetime|network|token|endpoints|snapshots|why|logs|exec)|\/snapshots\/([^/]+)|\/data\/(content|list|stat))?$/.exec(
        path,
      )
    if (!sbMatch) {
      return jsonError('not_found', 'No such endpoint', StatusCodes.NOT_FOUND)
    }

    const id = decodeURIComponent(sbMatch[1] ?? '')
    const action = sbMatch[2]
    const deleteSnapId = sbMatch[3] ? decodeURIComponent(sbMatch[3]) : undefined
    const dataOp = sbMatch[4]

    if (method === 'DELETE' && !action && !deleteSnapId && !dataOp) {
      return await withSandboxLock(store, id, async () => {
        const record = await store.getSandbox(id)
        if (!record || record.project !== project) {
          return Response.json({ existed: false })
        }
        await backend.destroy(id, record.generation)
        await store.deleteSandbox(id)
        await store.syncExpirationAlarm?.()
        return Response.json({ existed: true })
      })
    }

    if (method === 'POST' && action === 'start') {
      return await withSandboxLock(store, id, async () => {
        const record = await requireOwnedSandbox(
          store,
          backend,
          id,
          project,
          true,
        )
        const nextGen = record.generation + 1
        const secrets = record.sealedSecrets
          ? await unsealSecrets(options.tokenSecret, id, record.sealedSecrets)
          : undefined
        let handle: Awaited<ReturnType<typeof backend.start>>
        try {
          handle = await backend.start({
            ...record.spec,
            generation: nextGen,
            secrets,
            ...(record.spec.network === 'none' ? { egress: undefined } : {}),
          })
        } catch (error) {
          const live = await backend.inspect(id).catch(() => null)
          const latest = await store.getSandbox(id)
          if (latest && live && live.generation > latest.generation) {
            await store.putSandbox({
              ...latest,
              generation: live.generation,
              state: live.state,
              updatedAt: new Date().toISOString(),
            })
          }
          throw error
        }
        const latest = await store.getSandbox(id)
        if (!latest) {
          throw new ContainerBackendError(
            'not_found',
            `No such sandbox ${id}`,
            id,
          )
        }
        const updated: StoredSandbox = {
          ...latest,
          generation: nextGen,
          spec: { ...latest.spec, snapshotId: undefined },
          state: handle.state,
          guarantees: { ...handle.guarantees },
          updatedAt: new Date().toISOString(),
        }
        await store.putSandbox(updated)
        return Response.json({ sandbox: toView(updated, origin, edgeDomain) })
      })
    }

    if (method === 'POST' && action === 'wake') {
      return await withSandboxLock(store, id, async () => {
        const record = await requireOwnedSandbox(
          store,
          backend,
          id,
          project,
          true,
        )
        const handle = await backend.wake(id, record.generation)
        const latest = await store.getSandbox(id)
        if (!latest) {
          throw new ContainerBackendError(
            'not_found',
            `No such sandbox ${id}`,
            id,
          )
        }
        const updated: StoredSandbox = {
          ...latest,
          state: handle.state,
          guarantees: { ...handle.guarantees },
          updatedAt: new Date().toISOString(),
        }
        await store.putSandbox(updated)
        return Response.json({
          sandbox: toView(updated, origin, edgeDomain),
          tier: 'booted',
        })
      })
    }

    if (method === 'POST' && action === 'sleep') {
      return await withSandboxLock(store, id, async () => {
        const record = await requireOwnedSandbox(
          store,
          backend,
          id,
          project,
          true,
        )
        await backend.sleep(id, record.generation)
        const latest = await store.getSandbox(id)
        if (!latest) {
          throw new ContainerBackendError(
            'not_found',
            `No such sandbox ${id}`,
            id,
          )
        }
        const updated: StoredSandbox = {
          ...latest,
          state: 'sleeping',
          updatedAt: new Date().toISOString(),
        }
        await store.putSandbox(updated)
        return Response.json({
          sandbox: toView(updated, origin, edgeDomain),
          tier: 'stopped',
        })
      })
    }

    if (method === 'POST' && action === 'stop') {
      return await withSandboxLock(store, id, async () => {
        const record = await requireOwnedSandbox(
          store,
          backend,
          id,
          project,
          true,
        )
        await backend.signal(id, 'SIGTERM', record.generation)
        const latest = await store.getSandbox(id)
        if (!latest) {
          throw new ContainerBackendError(
            'not_found',
            `No such sandbox ${id}`,
            id,
          )
        }
        const updated: StoredSandbox = {
          ...latest,
          state: 'stopped',
          updatedAt: new Date().toISOString(),
        }
        await store.putSandbox(updated)
        return Response.json({ sandbox: toView(updated, origin, edgeDomain) })
      })
    }

    if (method === 'POST' && action === 'lifetime') {
      const body = (await request.json()) as {
        ttl?: number
        idle?: number
        keepAlive?: number
      }
      return await withSandboxLock(store, id, async () => {
        const record = await requireOwnedSandbox(
          store,
          backend,
          id,
          project,
          true,
        )
        const nowMs = Date.now()
        let idle = record.idle
        if (body.idle !== undefined) {
          idle = body.idle
          if (await backend.inspect(id)) {
            await backend.setInactivityTimeout(id, idle)
          }
        }
        const latest = await store.getSandbox(id)
        if (!latest) {
          throw new ContainerBackendError(
            'not_found',
            `No such sandbox ${id}`,
            id,
          )
        }
        let expiresAt = latest.expiresAt
        if (body.ttl !== undefined) expiresAt = computeExpiry(nowMs, body.ttl)
        if (body.keepAlive !== undefined && expiresAt !== null) {
          const currentMs = Date.parse(expiresAt)
          const candidateMs = nowMs + body.keepAlive * SDK_DEFAULTS.secondMs
          expiresAt = new Date(
            Number.isFinite(currentMs)
              ? Math.max(currentMs, candidateMs)
              : candidateMs,
          ).toISOString()
        }
        const nextIdle = body.idle !== undefined ? idle : latest.idle
        const updated: StoredSandbox = {
          ...latest,
          idle: nextIdle,
          expiresAt,
          spec: { ...latest.spec, idleSeconds: nextIdle },
          updatedAt: new Date(nowMs).toISOString(),
        }
        await store.putSandbox(updated)
        await store.syncExpirationAlarm?.()
        return Response.json(toView(updated, origin, edgeDomain))
      })
    }

    if (method === 'POST' && action === 'network') {
      const body = (await request.json()) as { network: 'internet' | 'none' }
      return await withSandboxLock(store, id, async () => {
        const record = await requireOwnedSandbox(
          store,
          backend,
          id,
          project,
          true,
        )
        if (record.state !== 'running' && record.state !== 'stopped') {
          throw new ContainerBackendError(
            'not_running',
            'Wake or stop the sandbox before changing network policy',
            id,
          )
        }
        if (record.state === 'stopped') {
          const { policy } = await backend.validateAsync({
            ...record.spec,
            network: body.network,
            secrets: undefined,
            ...(body.network === 'none' ? { egress: undefined } : {}),
          })
          if (await backend.inspect(id)) {
            await backend.updateEgress(id, policy, record.generation)
          }
          const latest = await store.getSandbox(id)
          if (!latest) {
            throw new ContainerBackendError(
              'not_found',
              `No such sandbox ${id}`,
              id,
            )
          }
          const updated: StoredSandbox = {
            ...latest,
            spec: { ...latest.spec, network: body.network, secrets: undefined },
            state: 'stopped',
            guarantees: cloudflareGuaranteesFor(policy.hostFirewall),
            updatedAt: new Date().toISOString(),
          }
          await store.putSandbox(updated)
          return Response.json(toView(updated, origin, edgeDomain))
        }

        const nextGen = record.generation + 1
        const secrets = record.sealedSecrets
          ? await unsealSecrets(options.tokenSecret, id, record.sealedSecrets)
          : undefined
        const startSpec: ContainerStartSpec = {
          ...record.spec,
          generation: nextGen,
          secrets,
          network: body.network,
          ...(body.network === 'none' ? { egress: undefined } : {}),
        }
        let handle: Awaited<ReturnType<typeof backend.start>>
        try {
          handle = await backend.start(startSpec)
        } catch (error) {
          const live = await backend.inspect(id).catch(() => null)
          const latest = await store.getSandbox(id)
          if (latest && live && live.generation > latest.generation) {
            await store.putSandbox({
              ...latest,
              generation: live.generation,
              state: live.state,
              updatedAt: new Date().toISOString(),
            })
          }
          throw error
        }
        const latest = await store.getSandbox(id)
        if (!latest) {
          throw new ContainerBackendError(
            'not_found',
            `No such sandbox ${id}`,
            id,
          )
        }
        const nextSpec: ContainerStartSpec = {
          ...latest.spec,
          generation: nextGen,
          network: body.network,
          secrets: undefined,
          snapshotId: undefined,
        }
        const updated: StoredSandbox = {
          ...latest,
          generation: nextGen,
          spec: nextSpec,
          state: handle.state,
          guarantees: { ...handle.guarantees },
          updatedAt: new Date().toISOString(),
        }
        await store.putSandbox(updated)
        return Response.json(toView(updated, origin, edgeDomain))
      })
    }

    let record = await requireOwnedSandbox(store, backend, id, project)

    if (method === 'GET' && !action && !deleteSnapId && !dataOp) {
      const refreshed = await reconcileRuntimeState(record, store, backend)
      if (!refreshed) {
        throw new ContainerBackendError(
          'not_found',
          `No such sandbox ${id}`,
          id,
        )
      }
      record = refreshed
      return Response.json(toView(record, origin, edgeDomain))
    }

    if (method === 'POST' && action === 'token') {
      const expiresAt =
        Math.floor(Date.now() / SDK_DEFAULTS.secondMs) + TOKEN_TTL_SECONDS
      const cap = await signSandboxToken(options.tokenSecret, {
        sub: id,
        epoch: record.generation,
        exp: expiresAt,
      })
      return Response.json({
        token: cap,
        expiresAt,
        epoch: record.generation,
        url: `${origin}/_sandboxes/${encodeURIComponent(id)}`,
        publicKey: '',
      })
    }

    if (method === 'GET' && action === 'endpoints') {
      return Response.json({
        endpoints: buildEndpoints(record, origin, edgeDomain),
      })
    }

    if (method === 'GET' && action === 'why') {
      return Response.json({
        network: {
          coverage: record.guarantees['host-firewall']
            ? 'hostname-gateway'
            : 'unavailable',
          truncated: false,
          destinations: [],
        },
        decisions: [
          {
            at: record.createdAt,
            reason: 'backend',
            message: 'Placed on Cloudflare Containers',
          },
        ],
      })
    }

    if (method === 'POST' && action === 'snapshots') {
      const snap = await backend.snapshot(id)
      const stored: StoredSnapshot = {
        id: snap.id,
        sandbox: id,
        project,
        sizeBytes: snap.sizeBytes,
        at: snap.at,
        spec: { ...record.spec, snapshotId: undefined },
      }
      await store.putSnapshot(stored)
      return Response.json(
        { id: stored.id, sizeBytes: stored.sizeBytes, at: stored.at },
        { status: StatusCodes.CREATED },
      )
    }

    if (method === 'GET' && action === 'snapshots') {
      const snaps = await store.listSnapshots(id)
      return Response.json({
        snapshots: snaps.map((item) => ({
          id: item.id,
          sizeBytes: item.sizeBytes,
          at: item.at,
        })),
      })
    }

    if (method === 'DELETE' && deleteSnapId) {
      const existed = await store.deleteSnapshot(id, deleteSnapId)
      if (existed) await backend.deleteSnapshot(deleteSnapId)
      return Response.json({ existed })
    }

    if (method === 'POST' && action === 'exec') {
      const body = (await request.json()) as {
        command: string[]
        timeout?: number
        env?: Record<string, string>
      }
      const res = await backend.exec(id, {
        command: body.command,
        env: body.env,
        timeoutSeconds: body.timeout,
      })
      const events: string[] = []
      if (res.stdout) {
        events.push(
          JSON.stringify({
            type: 'stdout',
            data: res.stdout,
            truncated: Boolean(res.stdoutTruncated),
          }),
        )
      }
      if (res.stderr) {
        events.push(
          JSON.stringify({
            type: 'stderr',
            data: res.stderr,
            truncated: Boolean(res.stderrTruncated),
          }),
        )
      }
      events.push(
        JSON.stringify({
          type: 'exit',
          code: res.code,
          timedOut: res.timedOut,
          killed: res.killed,
          durationMs: res.durationMs,
        }),
      )
      return new Response(`${events.join('\n')}\n`, {
        status: StatusCodes.OK,
        headers: { 'content-type': 'application/x-ndjson' },
      })
    }

    if (method === 'GET' && action === 'logs') {
      const tailParam = url.searchParams.get('tail')
      const since = url.searchParams.get('since') ?? undefined
      const tail = tailParam === null ? undefined : Number(tailParam)
      const text = await backend.logs(id, { tail, since })
      const at = Date.now()
      const encoder = new TextEncoder()
      const frame = text
        ? `${JSON.stringify({
            type: 'replay',
            chunks: [
              {
                at,
                process: SDK_DEFAULTS.logProcess,
                stream: 'stdout',
                bytes: encodeBase64(encoder.encode(text)),
              },
            ],
          })}\n`
        : ''
      return new Response(frame, {
        status: StatusCodes.OK,
        headers: { 'content-type': 'application/x-ndjson' },
      })
    }

    if (dataOp && options.data) {
      return await options.data(record, request)
    }

    return jsonError(
      'not_running',
      'Sandbox data access requires a running Cloudflare Container',
      StatusCodes.CONFLICT,
    )
  } catch (error) {
    return mapError(error)
  }
}
