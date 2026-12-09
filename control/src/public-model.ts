// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Public creation and templates map to sandbox intents; private handles and secrets never escape. */

import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import agentContract from '../../agent/openapi.json'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import { savedAddressNetwork } from './address-policy.ts'
import type { Make, PublicPort } from './api-schemas.ts'
import { makeSchema, templatePreviewSchema } from './api-schemas.ts'
import type { Db } from './database.ts'
import { SECOND_MS } from './durations.ts'
import { addresses, DEFAULT_EDGE_PORT_RANGE } from './edge-addresses.ts'
import { shownState } from './edge-routed.ts'
import { HERMITBOX_VERSION } from './generated/release.ts'
import {
  DEFAULT_IMAGE,
  DEFAULT_ISOLATION_ORDER,
  ISOLATIONS,
  type Isolation,
  type IsolationDefault,
  nodeIsolations,
  startsFromImage,
  VM_CPU_MILLIS,
  VM_CPU_PROBLEM,
} from './isolation.ts'
import type { MountSpec, NativeMounts } from './native-mounts.ts'
import { complete, fingerprint, operation } from './operations.ts'
import { UNIT_DEFAULTS, unitSpec } from './project-model.ts'
import { RuntimeFull } from './runtime-model.ts'
import {
  openedSpec,
  runtimeSpec,
  SandboxError,
  type Sandboxes,
  type SandboxSpec,
} from './sandboxes.ts'
import { SDK_DEFAULTS } from './sdk-defaults.ts'
import { jsonb, one, rows } from './sql.ts'
import {
  enrollStack,
  noReadyCopy,
  readyTemplateCopy,
  type StackPreparation,
} from './stack-templates.ts'
import { toolFeatures } from './tool-capabilities.ts'

type DeclarativeTemplate = Make & { isolation: Isolation }
type StoredTemplate = DeclarativeTemplate | { snapshot: string }

const networkNeeds = (body: Partial<Pick<Make, 'network'>>) =>
  body.network === 'none'
    ? [nodeSchema['x-hermitbox-network'].policyFeature]
    : []

/** A request naming no image, given the default one; it stays up as a process sandbox does. */
const withDefaultImage = <T extends Pick<Make, 'image' | 'entrypoint'>>(
  body: T,
): T => ({
  ...body,
  image: DEFAULT_IMAGE,
  entrypoint: body.entrypoint ?? [...SDK_DEFAULTS.entrypoint],
})

function validateImage(tier: Isolation, image?: string) {
  if (startsFromImage(tier) || !image) return
  const problem =
    tier === 'wasm'
      ? nodeSchema['x-hermitbox-wasm'].imageProblem
      : nodeSchema['x-hermitbox-process'].imageProblem
  z.object({ image: z.never({ error: problem }) }).parse({ image })
}

/**
 * Why a requested CPU field can't run on its tier: a weight is a container's alone, and a ceiling
 * runs in a container, in a process sandbox's own cgroup (placement then asks its tier for
 * cpu-limit) or, as whole vCPUs, in a VM.
 */
function cpuProblem(
  spec: SandboxSpec,
  field: 'cpuMillis' | 'cpuWeight',
): string | undefined {
  const value = spec.resources[field]
  if (
    value == null ||
    spec.isolation === 'container' ||
    spec.isolation === 'gvisor'
  )
    return undefined
  if (field === 'cpuMillis' && spec.isolation === 'process') return undefined
  if (field === 'cpuWeight' || spec.isolation !== 'vm')
    return nodeSchema['x-hermitbox-resources'].cpuLimitProblem
  return value < VM_CPU_MILLIS || value % VM_CPU_MILLIS
    ? VM_CPU_PROBLEM
    : undefined
}

/** The first CPU problem, as a field error, before units resize the request. */
function checkCpu(spec: SandboxSpec) {
  for (const field of ['cpuMillis', 'cpuWeight'] as const) {
    const problem = cpuProblem(spec, field)
    if (problem)
      z.object({
        resources: z.object({ [field]: z.never({ error: problem }) }),
      }).parse({
        resources: { [field]: spec.resources[field] },
      })
  }
}

/** What an open tier choice needs of a tier; it skips one that can't run the request's
 * processes, wasm among them. */
function openNeeds(
  body: Partial<Pick<Make, 'network' | 'requiredTools' | 'processes'>>,
) {
  return [
    ...networkNeeds(body),
    ...toolFeatures(body.requiredTools),
    ...(body.processes?.length
      ? [nodeSchema['x-hermitbox-processes'].feature]
      : []),
    ...(body.processes?.some((process) => process.readyPort !== undefined)
      ? [nodeSchema['x-hermitbox-processes'].readyFeature]
      : []),
  ]
}

/** A spec's processes run only where commands do, and no argument holds a secret's value:
 * arguments are kept with the spec where secrets are not. The node refuses the same
 * (`minSecretMatch`); the refusal names the secret, never its value. */
function checkProcesses(spec: SandboxSpec) {
  const shortest = nodeSchema['x-hermitbox-processes'].minSecretMatch
  const args = spec.processes?.flatMap((p) => p.command) ?? []
  const leaked = Object.entries(spec.secrets ?? {}).find(
    ([, value]) =>
      value !== '' &&
      args.some(
        (arg) =>
          arg === value || (value.length >= shortest && arg.includes(value)),
      ),
  )?.[0]
  if (leaked)
    throw new SandboxError(
      'invalid_request',
      `processes: an argument holds the value of secret ${leaked}; a process reads it from its environment instead`,
    )
  if (spec.processes?.length && spec.isolation === 'wasm')
    throw new SandboxError(
      'unsupported',
      'processes are unavailable on the wasm tier, which runs no commands',
    )
}

/** A create's refusal for a template the project doesn't have, with the commands that fix it. */
function noTemplate(name: string): SandboxError {
  return new SandboxError(
    'not_found',
    `No template named ${name} in this project: hermitbox template ls lists them, and hermitbox template create ${name} makes a built-in one`,
  )
}

/**
 * The tier a request naming none runs on. One naming no image or package runs the default image
 * on the first image tier that gives the required guarantees, where no tier without an image
 * gives them (`withImage`); a template never does.
 */
async function chooseDefaultTier(
  db: Db,
  isolationChoice: Sandboxes['engine']['isolationChoice'],
  defaultIsolation: IsolationDefault,
  required: readonly import('./guarantees.ts').Guarantee[],
  region?: string,
  only?: string,
  body: Partial<
    Pick<Make, 'network' | 'image' | 'packages' | 'requiredTools' | 'processes'>
  > = {},
  withImage = true,
): Promise<{ isolation: Isolation; image?: string }> {
  if (typeof defaultIsolation === 'string')
    return { isolation: defaultIsolation }
  const order = defaultIsolation.filter(
    (tier) =>
      (body.image ? startsFromImage(tier) : !startsFromImage(tier)) &&
      (!body.packages?.length || tier === 'wasm'),
  )
  const needs = openNeeds(body)
  const tier = await isolationChoice.firstIsolation(
    db,
    order,
    required,
    region,
    only,
    needs,
  )
  if (tier) return { isolation: tier }
  const imageTier =
    withImage && !body.image && !body.packages?.length
      ? await isolationChoice.firstIsolation(
          db,
          defaultIsolation.filter(startsFromImage),
          required,
          region,
          only,
          needs,
        )
      : undefined
  if (imageTier) return { isolation: imageTier, image: DEFAULT_IMAGE }
  if (
    body.image &&
    !(await isolationChoice.firstIsolation(db, order, [], region, only))
  ) {
    const native = await isolationChoice.firstIsolation(
      db,
      defaultIsolation,
      required,
      region,
      only,
      needs,
    )
    if (native) validateImage(native, body.image)
  }
  throw new SandboxError(
    'no_room',
    `No healthy node serves an eligible tier for this source (${defaultIsolation.join(', ')})${required.length ? ` with required guarantees: ${required.join(', ')}` : ''}${needs.length ? ` with required features: ${needs.join(', ')}` : ''}`,
  )
}

export class PublicModel {
  prepareStack?: StackPreparation
  mounts?: NativeMounts
  mountReady?: (id: string, project: string) => Promise<unknown>
  constructor(
    readonly db: Db,
    readonly boxes: Sandboxes,
    readonly domain: string,
    readonly portRange: readonly [number, number] = DEFAULT_EDGE_PORT_RANGE,
    readonly defaultIsolation: IsolationDefault = DEFAULT_ISOLATION_ORDER,
    readonly publicOrigin?: string,
    readonly require: import('./guarantees.ts').Guarantee[] = [],
  ) {}
  private defaultTier(
    required: readonly import('./guarantees.ts').Guarantee[],
    region?: string,
    only?: string,
    body: Partial<
      Pick<
        Make,
        'network' | 'image' | 'packages' | 'requiredTools' | 'processes'
      >
    > = {},
    withImage = true,
  ): Promise<{ isolation: Isolation; image?: string }> {
    return chooseDefaultTier(
      this.db,
      this.boxes.engine.isolationChoice,
      this.defaultIsolation,
      required,
      region,
      only,
      body,
      withImage,
    )
  }
  async defaultIsolationView(): Promise<import('./isolation.ts').Isolation> {
    if (typeof this.defaultIsolation === 'string') return this.defaultIsolation
    return (
      (await this.boxes.engine.isolationChoice.firstIsolation(
        this.db,
        this.defaultIsolation,
        this.require,
      )) ??
      this.defaultIsolation[0] ??
      'container'
    )
  }
  async view(id: string, project: string) {
    const sandbox = await this.boxes.get(id, project)
    const metadata = await one<{ public_ports: PublicPort[] }>(
      this.db,
      sql`SELECT public_ports FROM sandboxes WHERE id = ${id}`,
    )
    const assigned = await addresses(
      this.db,
      id,
      metadata?.public_ports ?? [],
      this.domain,
      this.portRange,
    )
    return {
      ...sandbox,
      agent: {
        url: this.publicOrigin
          ? `${this.publicOrigin.replace(/\/$/, '')}/sandboxes/${id}`
          : `https://${id}.${this.domain}`,
      },
      state: await shownState(this.db, id, sandbox.state),
      endpoints: sandbox.endpoints.map((e) => {
        const p = metadata?.public_ports.find((p) => p.name === e.name)
        return {
          ...e,
          protocol: p?.protocol,
          ...(p?.audience === 'public'
            ? {
                hostname:
                  assigned.find((a) => a.name === p.name)?.hostname ??
                  `${p.alias ?? id}.${this.domain}`,
                publicPort: assigned.find((a) => a.name === p.name)
                  ?.public_port,
              }
            : {}),
        }
      }),
    }
  }
  async create(
    project: string,
    body: Make,
    key?: string,
    options: {
      id?: string
      onlyNode?: string
      internal?: boolean
      onAdmitted?: (id: string) => void
    } = {},
  ) {
    // The stored fingerprint takes the secrets' keyed digest, never a plain hash of them.
    const op = await operation(this.db, project, 'create', key, {
      ...body,
      secrets: this.boxes.seal.digest(body.secrets ?? {}),
    })
    if (op.response) {
      const cached = op.response as Awaited<ReturnType<PublicModel['view']>>
      options.onAdmitted?.(cached.id)
      return cached
    }
    if (body.mounts?.length) {
      if (!body.start)
        throw new SandboxError(
          'invalid_request',
          'Initial mounts require start:true',
        )
      if (!this.mounts || !this.mountReady)
        throw new SandboxError(
          'unsupported',
          'Mount initialization is not configured',
        )
      if (!body.image && !body.snapshot && !body.template)
        body = {
          ...body,
          image: `ghcr.io/hermitbox/hermitbox-tools:${HERMITBOX_VERSION}`,
          entrypoint: body.entrypoint ?? [...SDK_DEFAULTS.entrypoint],
        }
    }
    if (body.services && !body.template)
      throw new SandboxError(
        'invalid_request',
        'Services require a stack template',
      )
    const sources = [body.image, body.snapshot, body.template].filter(
      Boolean,
    ).length
    if (sources > 1)
      throw new SandboxError(
        'invalid_request',
        'Choose exactly one of image, snapshot or template',
      )
    if (body.units !== undefined && body.resources !== undefined)
      throw new SandboxError(
        'invalid_request',
        'Choose units or explicit resources',
      )
    let snapshot = body.snapshot
    let stackCopy:
      | { template: string; region: string; node: string }
      | undefined
    let templateStart: string | undefined
    let templatePreview: SandboxSpec['templatePreview']
    if (body.template) {
      const template = await enrollStack(
        this.db,
        project,
        body.template,
        body.services,
      )
      if (!template) throw noTemplate(body.template)
      const version = await one<{
        snapshot: string
        start: string | null
        preview: unknown
      }>(
        this.db,
        sql`SELECT v.snapshot,v.start,v.preview FROM template_versions v JOIN templates t ON t.id=v.template WHERE t.id=${template.id} AND t.project=${project} ORDER BY v.version DESC LIMIT 1`,
      )
      if (version) {
        snapshot = version.snapshot
        templateStart = version.start ?? undefined
        if (version.preview && templateStart && !body.entrypoint)
          templatePreview = templatePreviewSchema.parse(version.preview)
      } else {
        const region = this.boxes.engine.physicalRegion(
          body.region ?? 'default',
        )
        let copy = await readyTemplateCopy(
          this.db,
          template.id,
          region,
          !!template.stack,
        )
        if (!copy && template.stack) {
          await this.warmTemplates(template.id, region)
          copy = await readyTemplateCopy(this.db, template.id, region, true)
        }
        if (!copy)
          throw await noReadyCopy(
            this.db,
            template.id,
            region,
            !!template.stack,
          )
        if (template.stack) {
          if (body.sparePorts === undefined && template.spare_ports != null)
            body = { ...body, sparePorts: template.spare_ports }
          stackCopy = { template: template.id, region, node: copy.node }
          templateStart = template.stack.start
          if (!body.entrypoint && template.stack.preview)
            templatePreview = templatePreviewSchema.parse(
              template.stack.preview,
            )
          else if (body.entrypoint && template.stack.serviceEntrypoint)
            body = {
              ...body,
              entrypoint: [
                ...template.stack.serviceEntrypoint,
                ...body.entrypoint,
              ],
            }
        }
        snapshot = copy.snapshot
      }
    }
    const templateEntrypoint =
      templateStart && !body.entrypoint
        ? ['sh', '-c', templateStart]
        : undefined
    if (templateEntrypoint) body = { ...body, entrypoint: templateEntrypoint }
    const source = snapshot
      ? (await this.boxes.snapshotRecord(snapshot, project)).spec
      : null
    const egressAddresses = body.egressAddresses ?? source?.egressAddresses
    savedAddressNetwork.parse({ network: body.network, egressAddresses })
    if (source?.fuseMounts && !body.mounts?.length)
      throw new SandboxError(
        'invalid_request',
        'A mounted snapshot must be forked with explicit mount credentials',
      )
    const inheritedRequirements = source?.require ?? []
    const requirements = [
      ...new Set([
        ...this.require,
        ...(stackCopy ? inheritedRequirements : []),
        ...(body.require ?? inheritedRequirements),
      ]),
    ]
    const chosen = body.isolation
      ? { isolation: body.isolation }
      : source
        ? { isolation: source.isolation }
        : await this.defaultTier(
            requirements,
            body.region,
            options.onlyNode,
            body,
          )
    const isolation = chosen.isolation
    if (chosen.image) body = withDefaultImage(body)
    if (sources === 0 && !chosen.image && startsFromImage(isolation))
      throw new SandboxError(
        'invalid_request',
        'Choose exactly one of image, snapshot or template',
      )
    // The tier a snapshot or template carries counts, so a container template stays mountable on
    // a deployment whose default tier is another.
    if (body.mounts?.length && isolation !== 'container')
      throw new SandboxError(
        'unsupported',
        `Bucket mounts are unsupported on the ${isolation} tier`,
      )
    const storage = body.storage ??
      source?.storage ?? { mountPath: '/data', sizeGb: 1 }
    const id = options.id ?? op.id
    if (!body.template && !body.entrypoint)
      templatePreview = source?.templatePreview
    const env = { ...source?.env, ...body.env }
    // A snapshot can move between sandboxes. Its project URLs always belong to this fork.
    if (source?.templatePreview) {
      delete env.HERMITBOX_PREVIEW_PATH
      delete env.HERMITBOX_PREVIEW_HOST
    }
    if (templatePreview) {
      env.HERMITBOX_PREVIEW_PATH = `/sandboxes/${encodeURIComponent(id)}/ports/${templatePreview.port}`
      env.HERMITBOX_PREVIEW_HOST = this.publicOrigin
        ? new URL(this.publicOrigin).hostname
        : `${id}-${templatePreview.port}.${this.domain}`
    }
    // These settings are part of a VM's saved memory shape, including a reservation of zero ports.
    const vmFork =
      snapshot && isolation === 'vm' && source?.isolation === 'vm'
        ? source
        : undefined
    const sparePorts = body.sparePorts ?? vmFork?.sparePorts
    let spec: SandboxSpec = {
      ...(source ?? {}),
      templatePreview,
      image: body.image ?? source?.image ?? '',
      ...((body.packages ?? source?.packages) === undefined
        ? {}
        : { packages: body.packages ?? source?.packages }),
      isolation,
      require: requirements,
      ...((body.requiredTools ?? source?.requiredTools)
        ? { requiredTools: body.requiredTools ?? source?.requiredTools }
        : {}),
      resourceDefaults:
        body.resources === undefined && body.units === undefined && source
          ? source.resourceDefaults
          : body.units === undefined
            ? {
                memory: body.resources === undefined,
                cpu:
                  body.resources?.cpuMillis == null &&
                  body.resources?.cpuWeight == null,
              }
            : { memory: false, cpu: false },
      resources: body.resources ??
        (body.units === undefined ? source?.resources : undefined) ?? {
          memoryMb:
            this.boxes.projects?.unit.memoryMb ?? UNIT_DEFAULTS.memoryMb,
        },
      units:
        body.units ??
        (body.resources === undefined ? source?.units : undefined),
      storage,
      ...(body.mounts?.length ? { fuseMounts: true } : {}),
      env: {
        ...env,
        ...(body.mounts?.length
          ? { [agentContract['x-hermitbox-tools'].mountsEnv]: 'required' }
          : {}),
      },
      secrets: { ...source?.secrets, ...body.secrets },
      labels: body.labels,
      name: body.name,
      metadata: body.metadata,
      autoDelete: body.autoDelete,
      // Code-template start uses the same default cwd as agent build commands.
      workdir:
        body.workdir ??
        source?.workdir ??
        (templateEntrypoint &&
        (isolation === 'container' || isolation === 'gvisor')
          ? storage.mountPath
          : undefined),
      user: body.user ?? source?.user,
      egress: body.egress ?? source?.egress,
      egressAddresses,
      processes: body.processes ?? source?.processes,
      agent: {
        domain: this.domain,
        keepAlive:
          body.entrypoint === undefined && vmFork?.agent
            ? vmFork.agent.keepAlive
            : JSON.stringify(body.entrypoint) ===
              JSON.stringify(SDK_DEFAULTS.entrypoint),
      },
      sparePorts: sparePorts ?? SDK_DEFAULTS.sparePorts,
      network: body.network,
      ...(body.entrypoint ? { entrypoint: body.entrypoint } : {}),
      ...(body.restart ? { restart: body.restart } : {}),
      ports: body.ports.map((p) => ({
        name: p.name,
        containerPort: p.port,
        protocol: p.protocol,
        audience: p.audience === 'public' ? ['edge', 'control'] : ['control'],
      })),
      ...(body.ttl ? { ttl: body.ttl } : {}),
      ...(body.idle ? { idle: body.idle } : {}),
    }
    validateImage(isolation, spec.image)
    if (
      spec.isolation === 'wasm' &&
      spec.ports?.some((port) => port.protocol === 'udp')
    )
      z.object({
        ports: z.never({ error: nodeSchema['x-hermitbox-wasm'].portProblem }),
      }).parse({
        ports: spec.ports,
      })
    if (spec.isolation !== 'wasm' && spec.packages?.length)
      z.object({
        packages: z.never({
          error: 'packages are available only on the wasm tier',
        }),
      }).parse({
        packages: spec.packages,
      })
    spec = Object.fromEntries(
      Object.entries(spec).filter(([, value]) => value !== undefined),
    ) as SandboxSpec
    checkCpu(spec)
    spec = unitSpec(spec, this.boxes.projects?.unit)
    if (
      body.user &&
      spec.isolation !== 'container' &&
      spec.isolation !== 'gvisor'
    )
      throw new SandboxError(
        'unsupported',
        `user selection is unavailable on the ${spec.isolation} tier`,
      )
    // Wasm never enforces an egress policy; a process node does only where it announces
    // tier-process:egress-hostnames and egress-addresses (kernel network policy), which placement checks.
    checkProcesses(spec)
    if ((body.egress || body.egressAddresses) && spec.isolation === 'wasm')
      throw new SandboxError(
        'unsupported',
        `egress policy is unavailable on the ${spec.isolation} tier`,
      )
    if (stackCopy) {
      const { template, region, node } = stackCopy
      const scheduler = this.boxes.engine.isolationChoice
      const request = scheduler.request(
        runtimeSpec(spec),
        region,
        [],
        null,
        node,
      )
      const target = (await scheduler.choose(this.db, request)).node?.id
      if (target && target !== node) {
        let local = await readyTemplateCopy(
          this.db,
          template,
          region,
          true,
          target,
        )
        if (!local) {
          await this.warmTemplates(template, region, target)
          local = await readyTemplateCopy(
            this.db,
            template,
            region,
            true,
            target,
          )
        }
        if (!local)
          throw new SandboxError(
            'no_room',
            'The selected node has no ready stack copy',
          )
        snapshot = local.snapshot
      }
    }
    let result: Awaited<ReturnType<Sandboxes['make']>>
    try {
      if (body.mounts?.length)
        await this.mounts?.save(id, project, body.mounts as MountSpec[])
      result = await this.boxes.make(project, spec, {
        id,
        region: body.region,
        start: body.start,
        snapshot,
        stackTemplate: stackCopy?.template,
        publicPorts: body.ports,
        admit: options.internal
          ? undefined
          : (q) => addresses(q, id, body.ports, this.domain, this.portRange),
        autoSpares: sparePorts === undefined,
        ...options,
      })
      if (body.mounts?.length) await this.mountReady?.(result.id, project)
    } catch (error) {
      if (body.mounts?.length) {
        await this.boxes.delete(id, project)
        await this.mounts?.remove(id)
        if (error instanceof RuntimeFull) error.kept = undefined
      }
      throw error
    }
    let view = await this.view(result.id, project)
    // Agent-only routes are new to otherwise synchronous create/fork calls. Wait for the
    // counted edge to acknowledge them before caching a successful creation response.
    while (view.state === 'starting') {
      await pause(SECOND_MS / 20)
      view = await this.view(result.id, project)
    }
    if (key) await complete(this.db, op.id, view)
    return view
  }
  async template(project: string, name: string, body: Make) {
    await this.boxes.projects?.write(project)
    const prior = (
      await one<{ spec: StoredTemplate }>(
        this.db,
        sql`SELECT spec FROM templates WHERE project=${project} AND name=${name}`,
      )
    )?.spec
    if (
      prior &&
      (!('isolation' in prior) || !ISOLATIONS.includes(prior.isolation))
    )
      throw new SandboxError(
        'idempotency_key_reused',
        'Template name has another spec',
      )
    const isolation =
      body.isolation ??
      (prior
        ? prior.isolation
        : (
            await this.defaultTier(
              [...this.require, ...(body.require ?? [])],
              body.region,
              undefined,
              body,
              false,
            )
          ).isolation)
    if (
      (!body.image && (isolation === 'container' || isolation === 'gvisor')) ||
      body.snapshot ||
      body.template
    )
      throw new SandboxError(
        'invalid_request',
        'A template starts from a tier-native specification',
      )
    const spec: DeclarativeTemplate = { ...body, isolation }
    const id = randomUUID()
    await this.db.execute(
      sql`INSERT INTO templates(id,project,name,spec) VALUES (${id},${project},${name},${jsonb(this.boxes.seal.stored({ record: 'template', owner: project, id }, spec))}) ON CONFLICT(project,name) DO NOTHING`,
    )
    const existing = await one<{ id: string; spec: StoredTemplate }>(
      this.db,
      sql`SELECT id,spec FROM templates WHERE project=${project} AND name=${name}`,
    )
    if (
      existing &&
      fingerprint(
        openedSpec(
          this.boxes.seal,
          { record: 'template', owner: project, id: existing.id },
          existing.spec,
        ),
      ) !== fingerprint(spec)
    )
      throw new SandboxError(
        'idempotency_key_reused',
        'Template name has another spec',
      )
    await this.warmTemplates()
    return (await this.templates(project)).find((t) => t.name === name)
  }
  async templates(project: string) {
    return rows<{ id: string; name: string; copies: unknown[] }>(
      this.db,
      sql`SELECT t.id,t.name,(SELECT COALESCE(max(v.version),0) FROM template_versions v WHERE v.template=t.id) AS version,COALESCE(jsonb_agg(jsonb_build_object('node',c.node,'ready',c.snapshot IS NOT NULL,'error',c.error)) FILTER(WHERE c.node IS NOT NULL),'[]') AS copies FROM templates t LEFT JOIN template_copies c ON c.template=t.id WHERE t.project=${project} GROUP BY t.id ORDER BY t.created_at`,
    )
  }
  async warmTemplates(requested?: string, region?: string, node?: string) {
    const templates = await rows<{
      id: string
      project: string
      spec: DeclarativeTemplate
      stack: import('./stack-templates.ts').StoredStack | null
    }>(
      this.db,
      sql`SELECT t.* FROM templates t JOIN projects p ON p.id=t.project WHERE NOT EXISTS(SELECT 1 FROM template_versions v WHERE v.template=t.id) AND p.state='active' AND (p.expires_at IS NULL OR p.expires_at>now()) AND (${requested ?? null}::text IS NULL OR t.id=${requested ?? null})`,
    )
    const nodes = await rows<{
      id: string
      region: string
      features: string[]
    }>(
      this.db,
      sql`SELECT id,region_key AS region,features FROM fleet_nodes WHERE lifecycle='active' AND duplicate_seen_at IS NULL
        AND (${region ?? null}::text IS NULL OR region_key=${region ?? null})
        AND (${node ?? null}::text IS NULL OR id::text=${node ?? null})`,
    )
    for (const { spec: sealed, ...t } of templates) {
      let spec: DeclarativeTemplate
      try {
        spec = openedSpec(
          this.boxes.seal,
          { record: 'template', owner: t.project, id: t.id },
          sealed,
        )
      } catch (error) {
        // One template whose secrets don't open is left cold; the others still warm.
        console.error(
          'Template not warmed',
          t.id,
          error instanceof SandboxError ? error.code : 'error',
        )
        if (requested === t.id) throw error
        continue
      }
      let failure: unknown
      for (const n of nodes) {
        if (!nodeIsolations(n.features).includes(spec.isolation)) continue
        const id = randomUUID()
        await this.db.execute(
          sql`INSERT INTO template_copies(template,node,sandbox) VALUES(${t.id},${n.id},${id}) ON CONFLICT DO NOTHING`,
        )
        const existing = await one<{ snapshot: string | null }>(
          this.db,
          sql`SELECT snapshot FROM template_copies WHERE template=${t.id} AND node=${n.id}`,
        )
        if (!existing) continue
        if (existing.snapshot) {
          if (requested) return
          continue
        }
        const ready = await this.boxes.withTemplateLock(
          t.id,
          n.id,
          async () => {
            const copy = await one<{
              sandbox: string
              snapshot: string | null
              retired: boolean
              running: boolean
            }>(
              this.db,
              sql`SELECT c.sandbox,c.snapshot,b.expires_at<=now() OR b.deleted_at IS NOT NULL AS retired,
              b.state='running' AND b.deleted_at IS NULL AS running
              FROM template_copies c LEFT JOIN sandboxes b ON b.id=c.sandbox AND b.project=${t.project} AND b.internal
              WHERE c.template=${t.id} AND c.node=${n.id}`,
            )
            if (!copy) return false
            if (copy.snapshot) return true
            if (t.stack && copy.retired) {
              if (copy.running)
                await this.boxes.stop(copy.sandbox, undefined, true)
              const replacement = await one<{ sandbox: string }>(
                this.db,
                sql`
              UPDATE template_copies SET sandbox=${randomUUID()},error=NULL
              WHERE template=${t.id} AND node=${n.id} AND sandbox=${copy.sandbox} AND snapshot IS NULL
              RETURNING sandbox`,
              )
              if (!replacement) return false
              copy.sandbox = replacement.sandbox
            }
            try {
              // Warm copies never receive sandbox-specific mount credentials.
              const { mounts: _, ...make } = spec
              const builder = await this.create(
                t.project,
                makeSchema.parse({ ...make, region: n.region, start: true }),
                undefined,
                { id: copy.sandbox, onlyNode: n.id, internal: true },
              )
              if (t.stack) {
                if (!this.prepareStack)
                  throw new SandboxError(
                    'unsupported',
                    'Stack preparation is unavailable',
                  )
                const running =
                  builder.state === 'stopped'
                    ? (await this.boxes.start(copy.sandbox, t.project)).sandbox
                    : builder
                if (running.node !== n.id)
                  throw new SandboxError(
                    'no_room',
                    'Stack builder moved from its assigned node',
                  )
                await this.prepareStack(t.stack, copy.sandbox, t.project)
              }
              await this.boxes.stop(copy.sandbox, t.project)
              await this.boxes.snapshot(
                copy.sandbox,
                t.project,
                async (q, snapshot) => {
                  const saved = await one(
                    q,
                    sql`UPDATE template_copies SET snapshot=${snapshot}, error=NULL
                WHERE template=${t.id} AND node=${n.id} AND EXISTS (
                  SELECT 1 FROM fleet_archives WHERE id=${snapshot} AND workload=${copy.sandbox} AND node_id=${n.id}
                ) RETURNING template`,
                  )
                  if (!saved)
                    throw new SandboxError(
                      'no_room',
                      'Stack snapshot was captured on another node',
                    )
                },
              )
              return true
            } catch (error) {
              failure = error
              try {
                if (t.stack) {
                  const running = await one(
                    this.db,
                    sql`
                  SELECT 1 FROM template_copies c JOIN templates t ON t.id=c.template
                  JOIN sandboxes b ON b.id=c.sandbox AND b.project=t.project
                  WHERE c.template=${t.id} AND c.node=${n.id} AND c.sandbox=${copy.sandbox} AND c.snapshot IS NULL
                    AND t.project=${t.project} AND b.internal AND b.state='running' AND b.deleted_at IS NULL`,
                  )
                  if (running)
                    await this.boxes.stop(copy.sandbox, undefined, true)
                }
              } finally {
                await this.db.execute(
                  sql`UPDATE template_copies SET error='not_ready'
                  WHERE template=${t.id} AND node=${n.id} AND sandbox=${copy.sandbox} AND snapshot IS NULL`,
                )
              }
              return false
            }
          },
        )
        if (requested && ready) return
      }
      if (requested && failure) throw failure
    }
  }
}
