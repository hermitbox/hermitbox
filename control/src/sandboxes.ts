// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Sandbox intent and lifecycle over the fleet engine; the node receives only its own spec. */

import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { sql } from 'drizzle-orm'
import type pg from 'pg'
import nodeSchema from '../../openapi/node-reads.openapi.json'
import { savedAddressNetwork } from './address-policy.ts'
import {
  DEFAULT_NETWORK,
  type SleepTier,
  type WakeSource,
  type WakeTier,
} from './api-schemas.ts'
import { type BackendView, workloadBackend } from './backend.ts'
import { type Db, type Queryable, UNIQUE_VIOLATION } from './database.ts'
import { MINUTE_S, SECOND_MS } from './durations.ts'
import { type Guarantee, workloadGuarantees } from './guarantees.ts'
import { decodeHandle, decodeSnapshot } from './handle.ts'
import { ISOLATIONS, type Isolation, nodeFeature } from './isolation.ts'
import { type NodeClient, NodeRefused } from './node-client.ts'
import { ensureProject, type ProjectAdmission } from './project-admission.ts'
import { type ProjectSpec, unitsFor } from './project-model.ts'
import { getNode } from './registry.ts'
import { RouteChanges } from './route-changes.ts'
import type { FleetRuntime } from './runtime-engine.ts'
import {
  type ProgressSink,
  RuntimeFull,
  type RuntimeHandle,
  type RuntimeSpec,
  runtimeKey,
  type SnapshotHandle,
} from './runtime-model.ts'
import {
  type SealedAt,
  type SecretSeal,
  UnreadableSecrets,
} from './sealed-secrets.ts'
import { withSessionLock } from './session-lock.ts'
import { event, jsonb, one, rows } from './sql.ts'
import { templateRetains } from './template-retention.ts'
import type { WorkloadReport, WorkloadSpec } from './wire.ts'
import { TRANSFER_MS } from './workload-api.ts'

type SandboxWake = { sandbox: Sandbox; tier: WakeTier }

export const SESSION_LIVE_SECONDS = 2 * MINUTE_S
export type SandboxSpec = ProjectSpec & {
  resourceDefaults?: RuntimeSpec['resourceDefaults']
  require?: Guarantee[]
  requiredTools?: import('./tool-capabilities.ts').RequiredTool[]
  fuseMounts?: boolean
  name?: string
  metadata?: Record<string, unknown>
  templatePreview?: { port: number; check: string[] }
  autoDelete?: boolean
}
export type SandboxState =
  | 'creating'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'sleeping'
  | 'resting'
  | 'restoring'
  | 'failed'
export interface Sandbox {
  templatePreview?: SandboxSpec['templatePreview']
  guarantees?: Record<Guarantee, boolean>
  backend?: BackendView
  name?: string
  labels?: Record<string, string>
  metadata?: Record<string, unknown>
  workdir?: string
  user?: string
  idle?: number
  autoDelete?: boolean
  exit?: NonNullable<WorkloadReport['exit']>
  isolation: Isolation
  network: NonNullable<WorkloadSpec['network']>
  files?: boolean
  agent?: boolean
  id: string
  project: string
  units?: number
  state: SandboxState
  node: string | null
  epoch: number | null
  endpoints: Array<{ name: string; host: string; port: number }>
  usage: unknown
  issues: unknown[]
  createdAt: string
  updatedAt: string
  expiresAt: string | null
}
export interface SandboxRow {
  internal: boolean
  quota_running: boolean
  id: string
  project: string
  spec: SandboxSpec
  region: string
  only_node?: string | null
  start_requested: boolean
  source_snapshot: string | null
  past_ttl?: boolean
  handle: RuntimeHandle | null
  state: SandboxState
  created_at: string
  updated_at: string
  activity_at: string
  expires_at: string | null
  deleted_at: string | null
  expired: boolean
  usage: unknown
}
export class SandboxError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
/**
 * Removes a sandbox placement refused for good while nothing of it was placed: no node holds it,
 * no archive or snapshot of its own exists. Such a create leaves no record, and a repeat with the
 * same Idempotency-Key starts afresh with the same id. False, and nothing removed, when anything was.
 */
async function forgetUnplaced(
  db: Db,
  engine: FleetRuntime,
  id: string,
): Promise<boolean> {
  const unplaced = await one(
    db,
    sql`SELECT 1 FROM sandboxes b WHERE b.id=${id}
      AND NOT EXISTS (SELECT 1 FROM fleet_placements p WHERE p.workload=b.id AND p.node_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM fleet_archives a WHERE a.workload=b.id AND a.status<>'deleted')
      AND NOT EXISTS (SELECT 1 FROM sandbox_snapshots s WHERE s.sandbox=b.id)`,
  )
  if (!unplaced) return false
  // A fork's adopted placement holds no data of its own; there is none at all for an image.
  await engine.destroy(runtimeKey(id))
  await db.transaction(async (t) => {
    await event(t, 'sandbox.deleted', { workload: id })
    await t.execute(sql`DELETE FROM edge_addresses WHERE sandbox=${id}`)
    await t.execute(sql`DELETE FROM sandbox_mounts WHERE sandbox=${id}`)
    await t.execute(sql`DELETE FROM sandboxes WHERE id=${id}`)
  })
  return true
}
function storedTier(spec: SandboxSpec): Isolation {
  if (!ISOLATIONS.includes(spec.isolation))
    throw new Error('Stored sandbox has no valid isolation tier')
  return spec.isolation
}
export function runtimeSpec(spec: SandboxSpec): RuntimeSpec {
  savedAddressNetwork.parse(spec)
  const defaults = nodeSchema.components.schemas.WorkloadSpec.properties
  // Use the saved reservation on both create and wake. The project unit may have changed since creation.
  const resources = spec.resources
  const needsProcessCeiling =
    spec.isolation === 'process' &&
    spec.require?.includes('cpu-limit') &&
    resources.cpuMillis == null
  return {
    require: spec.require,
    ...(spec.requiredTools?.length
      ? { requiredTools: spec.requiredTools }
      : {}),
    ...(spec.resourceDefaults
      ? { resourceDefaults: spec.resourceDefaults }
      : {}),
    image: spec.image,
    ...(spec.fuseMounts ? { fuseMounts: true } : {}),
    packages: spec.packages,
    ...(spec.workdir ? { workdir: spec.workdir } : {}),
    ...(spec.user ? { user: spec.user } : {}),
    ...(spec.egress && spec.network !== 'none' ? { egress: spec.egress } : {}),
    ...(spec.egressAddresses ? { egressAddresses: spec.egressAddresses } : {}),
    isolation: storedTier(spec),
    ...(spec.agent ? { agent: spec.agent } : {}),
    ...(spec.sparePorts === undefined ? {} : { sparePorts: spec.sparePorts }),
    ...(spec.network === undefined ? {} : { network: spec.network }),
    ...(spec.entrypoint ? { entrypoint: spec.entrypoint } : {}),
    ...(spec.processes?.length ? { processes: spec.processes } : {}),
    env: spec.env ?? {},
    secrets: spec.secrets ?? {},
    resources:
      needsProcessCeiling && resources.cpuReservationMillis != null
        ? { ...resources, cpuMillis: resources.cpuReservationMillis }
        : resources,
    storage: spec.storage,
    ports: (spec.ports ?? []).map((p) => ({
      name: p.name,
      port: p.containerPort,
      protocol: p.protocol ?? 'tcp',
      audience: p.audience,
    })),
    stop: {
      signal: spec.stop?.signal ?? (defaults.stop.default.signal as 'SIGTERM'),
      timeoutSeconds:
        spec.stop?.timeoutSeconds ?? defaults.stop.default.timeoutSeconds,
    },
    restart: spec.restart,
    labels: spec.labels ?? {},
    ...(spec.resumesOn ? { resumesOn: spec.resumesOn } : {}),
  }
}
/**
 * `spec` with its secrets opened for `at`. A record whose secrets don't open fails alone, with its
 * own refusal: the rest of its project, listed or used, never depends on it.
 */
export function openedSpec<T extends object>(
  seal: SecretSeal,
  at: SealedAt,
  spec: T,
): T {
  try {
    return seal.opened(at, spec)
  } catch (error) {
    if (!(error instanceof UnreadableSecrets)) throw error
    throw new SandboxError(
      'secrets_unreadable',
      `This ${at.record}'s secrets were stored in an earlier format or can't be opened here; recreate the ${at.record}`,
    )
  }
}
/** A sandbox row with its spec's secrets opened (`openedSpec`). */
export const openedRow = (seal: SecretSeal, row: SandboxRow): SandboxRow => ({
  ...row,
  spec: openedSpec(
    seal,
    { record: 'sandbox', owner: row.project, id: row.id },
    row.spec,
  ),
})

type SnapshotPublication = (q: Queryable, snapshot: string) => Promise<unknown>

/**
 * The node a new sandbox is kept to, stored with its row. A prebuilt stack project can contain
 * node-specific native dependencies, so a fork of a stack copy stays on the node that prepared it:
 * every restore and start of it, the first and each later one (`pin`). Where that node can't take
 * it, it is refused rather than moved, and it is never relocated (`keptMessage`).
 */
async function pinnedNode(
  q: Queryable,
  options: { stackTemplate?: string; snapshot?: string; onlyNode?: string },
): Promise<string | null> {
  if (!options.stackTemplate) return options.onlyNode ?? null
  const home = await one<{ node: string }>(
    q,
    sql`SELECT node FROM template_copies WHERE template=${options.stackTemplate} AND snapshot=${options.snapshot ?? null}`,
  )
  if (!home)
    throw new SandboxError('no_room', 'The stack copy is no longer available')
  if (options.onlyNode && options.onlyNode !== home.node)
    throw new SandboxError(
      'invalid_request',
      'The stack copy is on another node',
    )
  return home.node
}

/** The placement option that keeps `row` to its node, for every restore and start of it. */
const pin = (row: SandboxRow) =>
  row.only_node ? { onlyNode: row.only_node } : undefined
/** Why a sandbox kept to `node` is not moved off it, nor rebuilt elsewhere when that node is lost. */
const keptMessage = (node: string) =>
  `The sandbox is kept to node ${node}, which prepared its files; it is not moved to another node`

interface MakeOptions {
  id?: string
  region?: string
  start?: boolean
  snapshot?: string
  stackTemplate?: string
  onlyNode?: string
  internal?: boolean
  publicPorts?: unknown[]
  autoSpares?: boolean
  admit?: (q: Queryable) => Promise<unknown>
  onAdmitted?: (id: string) => void
}

export class Sandboxes {
  /** Wakes the edge asks this instance holds when a state or handle changes. */
  readonly routeChanges = new RouteChanges()
  afterRunning?: (id: string, project: string) => Promise<unknown>
  projects?: ProjectAdmission
  placement?: {
    refused: (region: string, spec: SandboxSpec) => Promise<void>
    succeeded: (region: string) => Promise<void>
  }
  constructor(
    readonly db: Db,
    readonly engine: FleetRuntime,
    private readonly locks: pg.Pool,
    readonly nodes: NodeClient,
    readonly seal: SecretSeal,
    private readonly templateLocks: pg.Pool,
  ) {}

  /** Waiters release their connection between lock attempts, leaving room for nested intent locks. */
  async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.locked(`sandbox:${id}`, work)
  }

  /** `work` alone across every control instance among holders of `key`, as `exclusive` holds a sandbox. */
  locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    return withSessionLock(this.locks, key, work)
  }

  withTemplateLock<T>(
    template: string,
    node: string,
    work: () => Promise<T>,
  ): Promise<T> {
    // Building a copy also needs lifecycle locks; keep their connections available.
    return withSessionLock(
      this.templateLocks,
      `sandbox:template:${template}:${node}`,
      work,
    )
  }

  /** The sandbox's row, its secrets opened unless `open` is false, for a use that never reads them. */
  async record(
    id: string,
    project?: string,
    allowExpired = false,
    open = true,
  ): Promise<SandboxRow> {
    const row = await one<SandboxRow>(
      this.db,
      sql`SELECT *, expires_at <= now() AS past_ttl FROM sandboxes WHERE id = ${id}`,
    )
    if (!row || (project !== undefined && row.project !== project))
      throw new SandboxError('not_found', 'No such sandbox')
    if (row.past_ttl && !row.deleted_at && !allowExpired)
      throw new SandboxError('gone', 'Sandbox TTL elapsed')
    if (row.deleted_at)
      throw new SandboxError(
        row.expired ? 'gone' : 'not_found',
        row.expired ? 'Sandbox TTL elapsed' : 'No such sandbox',
      )
    return open ? openedRow(this.seal, row) : row
  }
  async get(id: string, project?: string): Promise<Sandbox> {
    return this.view(await this.record(id, project, false, false))
  }
  async list(
    project: string,
    filters: { name?: string; labels?: Record<string, string> } = {},
  ): Promise<Sandbox[]> {
    return Promise.all(
      (
        await rows<SandboxRow>(
          this.db,
          sql`SELECT * FROM sandboxes WHERE project = ${project} ${filters.name ? sql`AND spec->>'name'=${filters.name}` : sql``} ${filters.labels && Object.keys(filters.labels).length ? sql`AND spec->'labels' @> ${jsonb(filters.labels)}` : sql``} AND NOT internal AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at`,
        )
      )
        // A view reads no secrets, so listing never opens them.
        .map((row) => this.view(row)),
    )
  }
  async view(row: SandboxRow): Promise<Sandbox> {
    const ref = row.handle ? decodeHandle(row.handle) : null
    const tier = storedTier(row.spec)
    const observed = ref?.node
      ? await one<{ features: string[]; report: WorkloadReport | null }>(
          this.db,
          sql`SELECT n.features,o.report FROM fleet_nodes n LEFT JOIN fleet_observations o
            ON o.node_id=n.id AND o.workload=${row.id} AND o.epoch=${ref.epoch} WHERE n.id=${ref.node}`,
        )
      : null
    const files =
      row.handle &&
      this.engine.nodeAddress(row.handle)?.features?.includes('files')
    const backend = observed
      ? workloadBackend(observed.features, tier, observed.report?.backend)
      : undefined
    return {
      name: row.spec.name,
      guarantees: workloadGuarantees(
        observed?.features ?? [],
        tier,
        observed?.report?.guarantees,
      ),
      ...(backend ? { backend } : {}),
      labels: row.spec.labels,
      metadata: row.spec.metadata,
      templatePreview: row.spec.templatePreview,
      workdir: row.spec.workdir ?? undefined,
      user: row.spec.user ?? undefined,
      idle: row.spec.idle,
      autoDelete: row.spec.autoDelete,
      isolation: tier,
      network: row.spec.network ?? DEFAULT_NETWORK,
      id: row.id,
      files: files || undefined,
      ...(ref?.agent ? { agent: true } : {}),
      project: row.project,
      units: unitsFor(row.spec, this.projects?.unit),
      state: row.state,
      node: ref?.node ?? null,
      epoch: ref?.epoch ?? null,
      endpoints: ref
        ? Object.keys(ref.ports).map((name) => ({
            name,
            ...this.engine.endpoint(
              row.handle as RuntimeHandle,
              name,
              'control',
            ),
          }))
        : [],
      usage: row.usage,
      issues: observed?.report?.issues ?? [],
      ...(observed?.report?.exit ? { exit: observed.report.exit } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    }
  }
  private sink(id: string, steps: string[] = []): ProgressSink {
    return {
      step: async (name) => {
        steps.push(name)
      },
      handle: async (handle) => {
        await this.db.execute(
          sql`UPDATE sandboxes SET route_listed_version = CASE WHEN handle IS DISTINCT FROM ${handle} THEN NULL ELSE route_listed_version END, handle = ${handle}, updated_at = now() WHERE id = ${id}`,
        )
        this.routeChanges.changed()
      },
    }
  }
  private async state(
    id: string,
    state: SandboxState,
    activity = false,
  ): Promise<void> {
    const changed = await one<{ project: string; mounted: boolean }>(
      this.db,
      sql`UPDATE sandboxes SET route_listed_version = CASE WHEN state <> ${state} THEN NULL ELSE route_listed_version END, state = ${state}, updated_at = now(), activity_at = CASE WHEN ${activity} THEN now() ELSE activity_at END WHERE id = ${id} RETURNING project,COALESCE((spec->>'fuseMounts')::boolean,false) AS mounted`,
    )
    this.routeChanges.changed()
    if (state === 'running' && changed?.mounted)
      await this.afterRunning?.(id, changed.project)
    await event(this.db, `sandbox.${state}`, { workload: id })
  }
  async make(
    project: string,
    spec: SandboxSpec,
    options: MakeOptions = {},
  ): Promise<Sandbox> {
    // Upkeep can retry a stored intent directly, before public request validation.
    savedAddressNetwork.parse(spec)
    const id = options.id ?? randomUUID()
    return this.exclusive(id, async () => {
      const insert = async (q: Queryable, prepared: SandboxSpec) => {
        if (prepared.autoDelete && !prepared.idle)
          throw new SandboxError(
            'invalid_request',
            'autoDelete requires an idle duration',
          )
        const onlyNode = await pinnedNode(q, options)
        const inserted = await q
          .execute(sql`INSERT INTO sandboxes (id, project, spec, region, expires_at, start_requested, source_snapshot, only_node, internal, public_ports, quota_running)
        VALUES (${id}, ${project}, ${jsonb(this.seal.stored({ record: 'sandbox', owner: project, id }, prepared))}, ${options.region ?? 'default'}, CASE WHEN ${prepared.ttl ?? null}::double precision IS NULL THEN NULL ELSE now() + (${prepared.ttl ?? null} * interval '1 second') END, ${options.start !== false}, ${options.snapshot ?? null}, ${onlyNode}, ${options.internal ?? false}, ${jsonb(options.publicPorts ?? [])},${options.start !== false}) ON CONFLICT (id) DO NOTHING RETURNING id`)
          .catch((error: unknown) => {
            const cause =
              error instanceof Error && error.cause ? error.cause : error
            if (
              cause &&
              typeof cause === 'object' &&
              'code' in cause &&
              cause.code === UNIQUE_VIOLATION &&
              'constraint' in cause &&
              cause.constraint === 'sandbox_project_name'
            )
              throw new SandboxError(
                'name_conflict',
                'Sandbox name is already in use',
              )
            throw error
          })
        if (inserted.rowCount)
          await event(q, 'sandbox.created', { workload: id })
        await options.admit?.(q)
      }
      if (this.projects)
        spec = await this.projects.create(
          project,
          id,
          spec,
          options.start !== false,
          (options.publicPorts ?? []).filter(
            (port) => (port as { audience?: string }).audience === 'public',
          ).length,
          insert,
          options.autoSpares,
        )
      else {
        await ensureProject(this.db, project)
        await insert(this.db, spec)
      }
      const row = await this.record(id, project)
      if (!isDeepStrictEqual(row.spec, spec))
        throw new SandboxError(
          'idempotency_key_reused',
          'Sandbox id has another spec',
        )
      options.onAdmitted?.(row.id)
      if (row.state !== 'creating' && row.state !== 'failed')
        return this.view(row)
      if (options.start !== false && !row.quota_running)
        await this.projects?.start(project, id, row.spec)
      try {
        if (row.source_snapshot) {
          const snap = await this.snapshotRecord(row.source_snapshot, project)
          const handle =
            row.handle ??
            (await this.engine.adopt(
              runtimeKey(id),
              { regionKey: row.region },
              runtimeSpec(spec),
            ))
          await this.sink(id).handle(handle)
          const restored = await this.engine.restore(
            handle,
            { kind: 'snapshot', snapshot: snap.handle },
            runtimeSpec(spec),
            this.sink(id),
            pin(row),
          )
          if (options.start !== false)
            await this.sink(id).handle(await this.engine.start(restored))
        } else {
          await this.engine.ensureProvisioned(
            runtimeKey(id),
            { regionKey: row.region },
            runtimeSpec(spec),
            this.sink(id),
            null,
            undefined,
            options.start !== false,
            row.only_node ?? undefined,
          )
        }
        await this.state(
          id,
          options.start === false ? 'stopped' : 'running',
          true,
        )
        await this.placement?.succeeded(row.region)
        return this.get(id, project)
      } catch (error) {
        if (error instanceof RuntimeFull) {
          await this.projects?.stopped(id)
          await this.placement?.refused(row.region, row.spec)
          // No node of the fleet as it stands takes it, and its caller, told no, holds no id.
          // A refusal for room keeps the record for upkeep to place once a node has it.
          if (error.lasting && (await forgetUnplaced(this.db, this.engine, id)))
            throw error
          error.kept = id
        }
        await this.state(id, 'failed')
        throw error
      }
    })
  }
  async start(id: string, project?: string) {
    return this.wake(id, project)
  }
  async network(
    id: string,
    project: string,
    network: NonNullable<WorkloadSpec['network']>,
  ) {
    return this.exclusive(id, async () => {
      const row = await this.record(id, project)
      if (!row.handle || !['running', 'stopped'].includes(row.state))
        throw new SandboxError(
          'not_running',
          'Wake or stop the sandbox before changing network policy',
        )
      const node = await this.engine.home(row.handle)
      if (
        !node ||
        !nodeFeature(node.features ?? [], 'network-policy', row.spec.isolation)
      )
        throw new SandboxError(
          'unsupported',
          'This node has no network-policy feature',
        )
      const spec = { ...row.spec, network }
      const next = runtimeSpec(spec)
      if ((row.spec.network ?? DEFAULT_NETWORK) === network) return
      await this.db.execute(
        sql`UPDATE sandboxes SET spec=${jsonb(this.seal.stored({ record: 'sandbox', owner: row.project, id }, spec))}, state='failed', start_requested=${row.state === 'running'}, route_listed_version=NULL, updated_at=now() WHERE id=${id}`,
      )
      const handle = await this.engine.apply(row.handle, next)
      await this.db.execute(
        sql`UPDATE sandboxes SET handle=${handle},state=${row.state},updated_at=now(),activity_at=now() WHERE id=${id}`,
      )
      await event(this.db, 'sandbox.network', {
        workload: id,
        data: { network },
      })
    })
  }
  async wake(
    id: string,
    project?: string,
    source: WakeSource = 'request',
  ): Promise<SandboxWake> {
    return this.exclusive(id, async () => {
      const startedAt = performance.now()
      const row = await this.record(id, project)
      const spec = runtimeSpec(row.spec)
      await this.projects?.start(row.project, id, row.spec)
      const steps: string[] = []
      const restoring = row.state === 'resting'
      try {
        if (restoring) {
          const [snap] = await this.snapshots(id, row.project)
          if (!snap || !row.handle)
            throw new SandboxError('not_found', 'No snapshot to restore')
          await this.state(id, 'restoring')
          const handle = await this.engine.restore(
            row.handle,
            { kind: 'snapshot', snapshot: snap.handle },
            spec,
            this.sink(id, steps),
            pin(row),
          )
          await this.sink(id).handle(await this.engine.start(handle))
        } else {
          await this.state(id, 'starting')
          await this.engine.ensureProvisioned(
            runtimeKey(id),
            { regionKey: row.region },
            spec,
            this.sink(id, steps),
            null,
            undefined,
            true,
            row.only_node ?? undefined,
          )
        }
        await this.placement?.succeeded(row.region)
        await this.state(id, 'running', true)
        const tier: WakeTier = restoring
          ? 'restored'
          : steps.findLast(
                (step) => step === 'resuming' || step === 'booting',
              ) === 'resuming'
            ? 'resumed'
            : 'booted'
        const durationMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        )
        if (row.state === 'sleeping' || row.state === 'resting')
          await event(this.db, 'sandbox.woken', {
            workload: id,
            data: { source, tier, durationMs },
          })
        return {
          sandbox: await this.get(id, row.project),
          tier,
        }
      } catch (error) {
        await this.state(id, row.state)
        if (
          !row.quota_running &&
          (error instanceof RuntimeFull ||
            (error instanceof NodeRefused && error.code === 'unsupported'))
        )
          await this.projects?.stopped(id)
        if (error instanceof RuntimeFull)
          await this.placement?.refused(row.region, row.spec)
        throw error
      }
    })
  }
  async stop(
    id: string,
    project?: string,
    allowExpired = false,
  ): Promise<Sandbox> {
    return this.exclusive(id, async () => {
      // Project freeze must stop retained builders even after TTL, without deleting their snapshots.
      // Stopping never reads secrets, so a sandbox whose secrets don't open still stops.
      const expired = allowExpired && project === undefined
      const row = await this.record(id, project, expired, false)
      if (project !== undefined) await this.projects?.write(row.project)
      if (row.handle && row.state !== 'resting')
        await this.engine.stop(row.handle)
      await this.projects?.stopped(id)
      await this.state(id, row.state === 'resting' ? 'resting' : 'stopped')
      return this.view(await this.record(id, row.project, expired, false))
    })
  }
  async sleep(
    id: string,
    project?: string,
  ): Promise<{ sandbox: Sandbox; tier: SleepTier }> {
    return this.exclusive(id, async () => {
      const row = await this.record(id, project)
      if (project !== undefined) await this.projects?.write(row.project)
      const tier =
        row.handle && row.state !== 'resting'
          ? await this.engine.sleep(row.handle)
          : 'stopped'
      if (tier === 'stopped') await this.projects?.stopped(id)
      await this.state(id, row.state === 'resting' ? 'resting' : 'sleeping')
      if (row.state !== 'resting' && row.state !== 'sleeping')
        await event(this.db, 'sandbox.sleep_requested', { workload: id })
      return { sandbox: await this.get(id, row.project), tier }
    })
  }
  async touch(id: string): Promise<void> {
    await this.db.execute(
      sql`UPDATE sandboxes SET activity_at = now() WHERE id = ${id} AND deleted_at IS NULL`,
    )
  }
  async snapshot(id: string, project?: string, publish?: SnapshotPublication) {
    return this.exclusive(id, async () => {
      const row = await this.record(id, project)
      return this.capture(row, true, publish)
    })
  }
  private async capture(
    row: SandboxRow,
    resume = true,
    publish?: SnapshotPublication,
  ) {
    if (!row.handle || row.state === 'resting')
      throw new SandboxError('not_stopped', 'Sandbox has no local data')
    const reservation = await this.projects?.reserveSnapshot(
      row.project,
      row.id,
    )
    const running = row.state === 'running'
    // A VM is copied asleep, keeping the memory a fork on its node takes (hermitboxd's local-forks).
    const asleep = row.state === 'sleeping' && row.spec.isolation === 'vm'
    let captured: SnapshotHandle | undefined
    let accepted = false
    try {
      if (running || (row.state === 'sleeping' && !asleep))
        await this.engine.stop(row.handle)
      if (!asleep) await this.state(row.id, 'stopped')
      const snap = await this.engine.snapshot(row.handle)
      captured = snap.snapshot
      const id = decodeSnapshot(snap.snapshot).archive
      const insert = async (q: Queryable) => {
        await q.execute(
          sql`INSERT INTO sandbox_snapshots (id, sandbox, handle, spec, size_bytes) VALUES (${id}, ${row.id}, ${snap.snapshot}, ${jsonb(this.seal.stored({ record: 'snapshot', owner: row.project, id }, row.spec))},${snap.sizeBytes}) ON CONFLICT (id) DO NOTHING`,
        )
        await publish?.(q, id)
      }
      if (this.projects && reservation)
        await this.projects.snapshot(
          row.project,
          reservation,
          snap.sizeBytes,
          insert,
        )
      else if (publish) await this.db.transaction(insert)
      else await insert(this.db)
      accepted = true
      return {
        id,
        handle: snap.snapshot,
        sizeBytes: snap.sizeBytes,
        at: snap.at,
      }
    } finally {
      if (captured && !accepted) await this.engine.deleteSnapshot(captured)
      if (reservation) await this.projects?.releaseSnapshot(reservation)
      if (running && resume) {
        await this.sink(row.id).handle(await this.engine.start(row.handle))
        await this.state(row.id, 'running')
      }
    }
  }
  async snapshots(id: string, project?: string) {
    await this.record(id, project, false, false)
    return rows<{ id: string; handle: SnapshotHandle }>(
      this.db,
      sql`SELECT id, handle FROM sandbox_snapshots WHERE sandbox = ${id} AND deleted_at IS NULL ORDER BY created_at DESC`,
    )
  }
  async snapshotRecord(id: string, project: string, open = true) {
    const row = await one<{
      id: string
      handle: SnapshotHandle
      spec: SandboxSpec
    }>(
      this.db,
      sql`SELECT s.id, s.handle, s.spec FROM sandbox_snapshots s JOIN sandboxes b ON b.id = s.sandbox WHERE s.id = ${id} AND b.project = ${project} AND s.deleted_at IS NULL`,
    )
    if (!row) throw new SandboxError('not_found', 'No such snapshot')
    storedTier(row.spec)
    const spec = open
      ? openedSpec(
          this.seal,
          { record: 'snapshot', owner: project, id },
          row.spec,
        )
      : row.spec
    return { ...row, spec }
  }
  async deleteSnapshot(id: string, snapshot: string, project?: string) {
    return this.exclusive(id, async () => {
      const row = await this.record(id, project, false, false)
      if (project !== undefined) await this.projects?.write(row.project)
      const snap = await this.snapshotRecord(snapshot, row.project, false)
      const held = await one<{ sandbox: string }>(
        this.db,
        sql`SELECT sandbox FROM sandbox_snapshots WHERE id = ${snapshot}`,
      )
      if (held?.sandbox !== id)
        throw new SandboxError('not_found', 'No such snapshot')
      if (await templateRetains(this.db, { snapshot }))
        throw new SandboxError(
          'forbidden',
          'Snapshot is retained by a template',
        )
      await this.engine.deleteSnapshot(snap.handle)
      await this.db.execute(
        sql`UPDATE sandbox_snapshots SET deleted_at = now(), spec = spec - 'secrets' WHERE id = ${snapshot}`,
      )
      return { existed: true }
    })
  }
  async rest(id: string, project?: string): Promise<Sandbox> {
    return this.exclusive(id, async () => {
      const row = await this.record(id, project)
      if (project !== undefined) await this.projects?.write(row.project)
      if (row.state === 'resting') return this.view(row)
      await this.capture(row, false)
      await this.engine.stop(row.handle as RuntimeHandle)
      const began = Date.now()
      while (true) {
        const pending = await rows<{ id: string }>(
          this.db,
          sql`SELECT id FROM fleet_archives WHERE workload=${id} AND local_id IS NOT NULL AND local_deleted_at IS NULL AND status NOT IN ('ready','deleted')`,
        )
        if (pending.length === 0) break
        for (const archive of pending) {
          const result = await this.engine.upload(archive.id)
          if (result === 'failed' || Date.now() - began >= TRANSFER_MS)
            throw new SandboxError(
              'not_stopped',
              'Snapshot upload did not complete; local data is retained',
            )
        }
        await pause(SECOND_MS)
      }
      await this.sink(id).handle(
        await this.engine.release(row.handle as RuntimeHandle),
      )
      await this.projects?.stopped(id)
      await this.state(id, 'resting')
      return this.get(id, row.project)
    })
  }
  async delete(
    id: string,
    project?: string,
    expired = false,
  ): Promise<{ existed: boolean }> {
    return this.exclusive(id, () => this.deleteLocked(id, project, expired))
  }
  private async deleteLocked(
    id: string,
    project?: string,
    expired = false,
  ): Promise<{ existed: boolean }> {
    const row = await one<SandboxRow>(
      this.db,
      sql`SELECT * FROM sandboxes WHERE id = ${id}`,
    )
    if (
      !row ||
      row.deleted_at ||
      (project !== undefined && row.project !== project)
    )
      return { existed: false }
    if (project !== undefined) await this.projects?.write(row.project)
    if (await templateRetains(this.db, { sandbox: id }))
      throw new SandboxError(
        'forbidden',
        'Sandbox data is retained by a template',
      )
    await this.engine.destroy(row.handle ?? runtimeKey(id))
    await this.db.execute(
      sql`UPDATE sandboxes SET deleted_at = now(), expired = ${expired}, updated_at = now(), spec = spec - 'secrets' WHERE id = ${id}`,
    )
    await this.db.execute(
      sql`UPDATE sandbox_snapshots SET deleted_at = now(), spec = spec - 'secrets' WHERE sandbox = ${id}`,
    )
    await this.db.execute(
      sql`UPDATE edge_addresses SET retired_at=COALESCE(retired_at,now()) WHERE sandbox=${id}`,
    )
    await this.db.execute(sql`DELETE FROM sandbox_mounts WHERE sandbox=${id}`)
    await this.db.execute(
      sql`UPDATE sandbox_ssh SET revoked_at=COALESCE(revoked_at,now()) WHERE sandbox=${id}`,
    )
    await event(this.db, expired ? 'sandbox.expired' : 'sandbox.deleted', {
      workload: id,
    })
    return { existed: true }
  }
  async relocate(id: string): Promise<void> {
    await this.exclusive(id, async () => {
      const row = await this.record(id)
      if (!row.handle || row.state === 'resting') return
      if (row.only_node)
        throw new SandboxError('unsupported', keptMessage(row.only_node))
      const spec = runtimeSpec(row.spec)
      const ref = decodeHandle(row.handle)
      const node = ref.node ? await getNode(this.db, ref.node) : null
      let from: SnapshotHandle | undefined
      const storeFence = await one(
        this.db,
        sql`SELECT 1 FROM store_lease_fences WHERE workload=${id} AND node_id=${ref.node} AND epoch=${ref.epoch}`,
      )
      if (node?.lifecycle === 'lost' || storeFence) {
        const snapshot = await one<{ handle: SnapshotHandle }>(
          this.db,
          sql`SELECT s.handle FROM sandbox_snapshots s JOIN fleet_archives a ON a.id = s.id WHERE s.sandbox = ${id} AND s.deleted_at IS NULL AND a.status = 'ready' ORDER BY s.created_at DESC LIMIT 1`,
        )
        if (!snapshot)
          throw new SandboxError(
            'not_found',
            'A lost node has no uploaded snapshot to rebuild',
          )
        from = snapshot.handle
      } else await this.engine.stop(row.handle)
      const handle = await this.engine.relocate(
        row.handle,
        { regionKey: row.region },
        spec,
        this.sink(id),
        from,
      )
      await this.sink(id).handle(handle)
      if (row.state === 'running')
        await this.sink(id).handle(await this.engine.start(handle))
    })
  }
  async sleepIfIdle(id: string): Promise<void> {
    await this.exclusive(id, async () => {
      const idle = await one<SandboxRow>(
        this.db,
        sql`SELECT b.* FROM sandboxes b WHERE b.id=${id} AND b.deleted_at IS NULL AND b.state='running' AND (b.expires_at IS NULL OR b.expires_at>now()) AND b.spec->>'idle' IS NOT NULL AND b.activity_at + ((b.spec->>'idle')::double precision * interval '1 second') < now() AND NOT EXISTS(SELECT 1 FROM sandbox_sessions s WHERE s.sandbox=b.id AND s.seen_at>now()-(${SESSION_LIVE_SECONDS}*interval '1 second'))
          AND NOT EXISTS(SELECT 1 FROM fleet_placements p JOIN fleet_observations o ON o.workload=p.workload AND o.node_id=p.node_id AND o.epoch=p.epoch
            WHERE p.workload=b.id AND o.report->'agent' IS NOT NULL AND o.observed_at>now()-(${SESSION_LIVE_SECONDS}*interval '1 second')
            AND (COALESCE((o.report->'agent'->>'activeStreams')::double precision,0)>0
              OR to_timestamp(LEAST(COALESCE((o.report->'agent'->>'activityAt')::double precision,0),EXTRACT(EPOCH FROM now()))) + ((b.spec->>'idle')::double precision*interval '1 second')>now()))`,
      )
      if (!idle) return
      if (idle.spec.autoDelete) {
        await this.deleteLocked(id)
        await event(this.db, 'sandbox.idle_deleted', { workload: id })
        return
      }
      const tier = idle.handle
        ? await this.engine.sleep(idle.handle)
        : 'stopped'
      if (tier === 'stopped') await this.projects?.stopped(id)
      await this.state(id, 'sleeping')
      await event(this.db, 'sandbox.idle_slept', { workload: id })
    })
  }
}
