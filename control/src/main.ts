// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Compose control's Postgres, fleet identity, node endpoint, operator API and serialized upkeep. */

import { isIP } from 'node:net'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { ArchiveKeyRing } from './archive-keys.ts'
import { FleetStore } from './archive-transport.ts'
import { Autoscale } from './autoscale.ts'
import { CaTrustSet, controlPlaneName, FleetCa } from './ca.ts'
import { type ControlConfig, loadConfig } from './config.ts'
import { ControlMetrics } from './control-metrics.ts'
import {
  createDb,
  createPool,
  migrationsFolder,
  waitForDatabase,
} from './database.ts'
import { DAY_MS, MAX_TIMEOUT_MS, MINUTE_MS } from './durations.ts'
import { edgeApi } from './edge-api.ts'
import { EdgeService } from './edge-service.ts'
import { HERMITBOX_VERSION } from './generated/release.ts'
import { bootstrapKey, withKeys } from './keys.ts'
import { NodeClient, splitAddress } from './node-client.ts'
import { startNodeEndpoint } from './node-endpoint.ts'
import { createOperatorApi } from './operator-api.ts'
import { withUpgrades } from './operator-upgrades.ts'
import { ensureProject, ProjectAdmission } from './project-admission.ts'
import { withProjects } from './project-api.ts'
import { Projects } from './projects.ts'
import { withProviders } from './provider-api.ts'
import { ProviderLedger } from './provider-ledger.ts'
import type { Provider } from './providers/provider.ts'
import { createProviders } from './providers.ts'
import { createPublicApi } from './public-api.ts'
import { RequestTracing } from './request-tracing.ts'
import { FleetRuntime } from './runtime-engine.ts'
import { SandboxUpkeep } from './sandbox-upkeep.ts'
import { Sandboxes } from './sandboxes.ts'
import { digestKey, SecretSeal } from './sealed-secrets.ts'
import { servedMachine } from './served-machine.ts'
import { S3ArchiveStore } from './store.ts'
import { StoreLeaseAuthority } from './store-lease.ts'
import { S3LeaseBucket } from './store-lease-bucket.ts'
import { withWelcome } from './welcome.ts'

export async function startControl(
  config: ControlConfig = loadConfig(),
  options: {
    providers?: ReadonlyMap<string, Provider>
    gatewayHealth?: () => Response
    welcomeBoundary?: string
  } = {},
) {
  const pool = createPool(config.database)
  const lockPool = createPool(config.database)
  const templateLocks = createPool(config.database, 2)
  const db = createDb(pool)
  const metrics = new ControlMetrics(db, {
    queries: pool,
    locks: lockPool,
    templates: templateLocks,
  })
  await waitForDatabase(pool)
  await migrate(db, { migrationsFolder })
  await ensureProject(db, config.project)
  if (config.bootstrapKey)
    await bootstrapKey(db, config.project, config.bootstrapKey)
  const ca = await FleetCa.fromPem(config.caCert, config.caKey)
  const caTrust = CaTrustSet.from(
    ca,
    config.caTrustBundle,
    config.caOverlapUntil,
  )
  let clientIdentity = await ca.identity(
    controlPlaneName(config.deployment),
    'client',
    2,
  )
  const tracing = new RequestTracing(config.tracesEndpoint)
  const nodes = new NodeClient(
    { ...clientIdentity, caPem: caTrust.trustedPems() },
    config.deployment,
    () => tracing.headers(),
  )
  const thresholds = {
    suspectSeconds: config.suspectSeconds,
    unavailableSeconds: config.unavailableSeconds,
  }
  // Stored digests of what holds secrets are keyed by the deployment, not the rotating sealing ring.
  const digests = digestKey(config.providerSealKey)
  const archiveKeys = config.archiveKeys.length
    ? await ArchiveKeyRing.fromIdentities(config.archiveKeys)
    : undefined
  let storeLease: StoreLeaseAuthority | undefined
  const runtime = new FleetRuntime({
    log: (message, fields) =>
      console.warn(`fleet: ${message}`, {
        ...fields,
        traceId: tracing.traceId,
      }),
    reportSelection: (decision) => metrics.fleet.selection(decision),
    beforeStart: (nodeId, workload, epoch) =>
      storeLease?.beforeStart(nodeId, workload, epoch) ?? Promise.resolve(),
    db,
    nodes,
    store: new FleetStore(new S3ArchiveStore(config.s3), config.deployment),
    deployment: config.deployment,
    regionMap: config.regionMap,
    placement: config.placement,
    cpuMillisPerGb: config.cpuMillisPerGb,
    thresholds,
    suspend: config.suspend,
    auditRetentionDays: config.auditRetentionDays,
    digestKey: digests,
    archiveKeys,
    requireArchiveEncryption: config.archiveEncryption === 'required',
  })
  const sandboxes = new Sandboxes(
    db,
    runtime,
    lockPool,
    nodes,
    new SecretSeal(config.secretKeys, digests),
    templateLocks,
  )
  const sandboxUpkeep = new SandboxUpkeep(sandboxes)
  const projectAdmission = new ProjectAdmission(
    db,
    config.unit,
    config.projectDefaults,
  )
  sandboxes.projects = projectAdmission
  const projects = new Projects(projectAdmission, sandboxes)
  if (config.storeLease.enabled) {
    const bucket = new S3LeaseBucket(config.s3)
    await bucket.probe(`${config.deployment}/store-leases/v1`)
    storeLease = new StoreLeaseAuthority(
      db,
      sandboxes,
      nodes,
      bucket,
      config.deployment,
      config.storeLease.seconds,
      config.storeLease.renewSeconds,
    )
  }
  const unwatch = await runtime.watchRegistry()
  const endpoint = await startNodeEndpoint({
    db,
    ca,
    caTrust,
    registry: {
      deployment: config.deployment,
      heartbeatSeconds: config.heartbeatSeconds,
      leaseSeconds: config.leaseSeconds,
      certDays: config.certDays,
      renewDays: config.renewDays,
    },
    listen: splitAddress(config.nodeListen),
    names: {
      dns: config.endpointHosts.filter((host) => !isIP(host)),
      ips: config.endpointHosts.filter((host) => Boolean(isIP(host))),
    },
    hermitboxdBin: config.hermitboxdBin,
    agentBin: config.agentBin,
    upgrades: config.upgrades,
  })
  const joinPoint = {
    url: config.joinUrl,
    get caPem() {
      return caTrust.bundlePem()
    },
    deployment: config.deployment,
  }
  const operator = createOperatorApi({
    db,
    tracing,
    metrics,
    runtime,
    thresholds,
    token: config.operatorToken,
    relocate: (id) => sandboxes.relocate(id),
    endpointStats: endpoint.stats,
    join: joinPoint,
    regions: [...new Set(['default', ...Object.values(config.regionMap)])],
    unit: config.unit,
  })
  withUpgrades(operator, { db, release: endpoint.release })
  withKeys(operator, db, config.project)
  withProjects(operator, projects)
  const providers =
    options.providers ?? createProviders(config.providerEnv, config.deployment)
  const hosts = new ProviderLedger(
    db,
    sandboxes,
    providers,
    joinPoint,
    config.providerSealKey,
    config.providerImages,
  )
  const joinable = await servedMachine(config.hermitboxdBin, config.agentBin)
  if (joinable === null && config.autoscale.enabled)
    console.error(
      'autoscale: the served hermitboxd is missing, or the served agent is for another machine; no host is ordered',
    )
  const scaling = new Autoscale(
    db,
    sandboxes,
    hosts,
    { ...config.autoscale, cpuMillisPerGb: config.cpuMillisPerGb },
    thresholds,
    joinable,
  )
  sandboxes.placement = {
    refused: (region, spec) => scaling.refused(region, spec),
    succeeded: (region) => scaling.succeeded(region),
  }
  withProviders(operator, hosts, scaling)
  const api = createPublicApi({
    db,
    tracing,
    metrics,
    boxes: sandboxes,
    defaultIsolation: config.defaultIsolation,
    require: config.require,
    publicOrigin: config.publicOrigin,
    managedApiTls: config.managedApiTls,
    nodes,
    domain: config.publicDomain,
    edgePortRange: config.edgePortRange,
    repoImage: config.repoImage,
    secretKeys: config.secretKeys,
    webhookSealKey: config.providerSealKey,
    webhookAllowHosts: config.webhookAllowHosts,
  })
  withWelcome(api.app, {
    db,
    origin: config.publicOrigin,
    siteUrl: config.siteUrl,
    isolation: () => api.model.defaultIsolationView(),
    platform: process.env.HERMITBOX_HOSTING_PLATFORM,
    platformKey: Boolean(process.env.HERMITBOX_BOOTSTRAP_API_KEY),
    boundary: options.welcomeBoundary,
  })
  const edge = new EdgeService(
    db,
    sandboxes,
    config.publicDomain,
    config.edgePortRange,
    api.agents,
  )
  if (config.publicOrigin) api.agents.localOrigin = config.publicOrigin
  api.app.route('/edge/v1', edgeApi(edge, config.edgeToken))
  if (options.gatewayHealth)
    api.app.get('/healthz', () => options.gatewayHealth?.() as Response)
  const publicListen = splitAddress(config.apiListen)
  const publicServer = Bun.serve({
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    hostname: publicListen.host,
    port: publicListen.port,
    fetch: (request, server) =>
      api.app.fetch(request, {
        beginStream: () => server.timeout(request, 0),
        peerAddress: server.requestIP(request)?.address,
      }),
  })
  const listen = splitAddress(config.operatorListen)
  const server = Bun.serve({
    hostname: listen.host,
    port: listen.port,
    fetch: (request, server) =>
      operator.fetch(request, {
        peerAddress: server.requestIP(request)?.address,
      }),
  })
  let maintaining = false
  const upkeep = setInterval(() => {
    if (maintaining) return
    maintaining = true
    sandboxes
      .exclusive('__upkeep__', async () => {
        await storeLease?.tick()
        await projects.upkeep()
        await scaling.tick()
        await sandboxUpkeep.upkeep()
        await api.mounts.maintain((id, project) =>
          api.agents.controlToken(
            id,
            project,
            config.publicOrigin ?? 'https://hermitbox.invalid',
          ),
        )
        await api.model.warmTemplates()
      })
      .catch((error) =>
        console.error(
          'upkeep failed',
          error instanceof Error ? error.name : 'error',
        ),
      )
      .finally(() => {
        maintaining = false
      })
  }, MINUTE_MS)
  // Deliveries keep their own timer: a slow or failing upkeep step above never holds them, and
  // their leases keep two control instances from sending one delivery twice.
  let delivering = false
  const deliveries = setInterval(() => {
    if (delivering) return
    delivering = true
    api.webhooks
      .tick()
      .catch((error) =>
        console.error(
          'webhook delivery failed',
          error instanceof Error ? error.name : 'error',
        ),
      )
      .finally(() => {
        delivering = false
      })
  }, MINUTE_MS)
  const rotation = setInterval(() => {
    ca.identity(controlPlaneName(config.deployment), 'client', 2)
      .then((identity) => {
        clientIdentity = identity
        nodes.rotate({ ...identity, caPem: caTrust.trustedPems() })
      })
      .catch((error) =>
        console.error(
          'client certificate renewal failed',
          error instanceof Error ? error.name : 'error',
        ),
      )
  }, DAY_MS)
  let overlapTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleOverlapExpiry = () => {
    const waitMs = caTrust.nextExpiryMs()
    if (waitMs === null) return
    overlapTimer = setTimeout(
      () => {
        nodes.rotate({ ...clientIdentity, caPem: caTrust.trustedPems() })
        scheduleOverlapExpiry()
      },
      Math.min(Math.max(waitMs, 1), MAX_TIMEOUT_MS),
    )
    overlapTimer.unref()
  }
  scheduleOverlapExpiry()
  return {
    db,
    runtime,
    edge,
    sandboxes,
    projects,
    hosts,
    scaling,
    storeLease,
    nodes,
    ca,
    caTrust,
    config,
    operatorUrl: server.url.toString(),
    apiUrl: publicServer.url.toString(),
    stop: async () => {
      clearInterval(upkeep)
      clearInterval(deliveries)
      clearInterval(rotation)
      clearTimeout(overlapTimer)
      await hosts.settle()
      unwatch()
      server.stop(true)
      publicServer.stop(true)
      await endpoint.stop()
      nodes.close()
      await tracing.close()
      await templateLocks.end()
      await lockPool.end()
      await pool.end()
    },
  }
}
if (import.meta.main && process.argv[2] === '--version') {
  console.log(`hermitbox-control ${HERMITBOX_VERSION}`)
  process.exit(0)
}
if (import.meta.main) {
  const control = await startControl()
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      void control.stop().then(
        () => process.exit(0),
        (error) => {
          console.error(
            'Control stop failed',
            error instanceof Error ? error.name : 'error',
          )
          process.exit(1)
        },
      )
    })
  console.log('hermitbox control listening')
}
