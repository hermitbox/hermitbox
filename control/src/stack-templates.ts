// SPDX-License-Identifier: AGPL-3.0-only
/** Built-in projects use the same scoped, per-node snapshot copies as user templates. */
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { builtinProject } from '../../templates/stacks/projects.ts'
import { composeStackService } from '../../templates/stacks/services/compose.ts'
import { makeSchema } from './api-schemas.ts'
import type { Db } from './database.ts'
import { SECOND_MS } from './durations.ts'
import { decodeHandle } from './handle.ts'
import { type Isolation, nodeIsolations } from './isolation.ts'
import type { NodeClient } from './node-client.ts'
import { tierRefusal } from './placement.ts'
import { ProjectAdmission } from './project-admission.ts'
import { checkLimit } from './project-model.ts'
import { SandboxError, type Sandboxes } from './sandboxes.ts'
import { SDK_DEFAULTS } from './sdk-defaults.ts'
import { jsonb, one, rows } from './sql.ts'
import {
  claimServiceDirectory,
  composeImported,
  importedVersion,
} from './stack-import-services.ts'
import type { ExecResponse, TierOff } from './wire.ts'

/** The longest piece of a failed step's output its refusal quotes. */
const QUOTED_OUTPUT_CHARS = 300
/** A line that reports an error: Maven's `[ERROR]`, npm's `npm error`, Cargo's and Go's `error:`. */
const FIRST_ERROR = /\berror\b/i

/**
 * A failed preparation step's refusal, saying how it ended and the first line
 * that reports an error (standard error first), or else the last line it
 * wrote, so a build's own reason reaches whoever asked for the sandbox.
 */
export function preparationFailure(
  result: Pick<ExecResponse, 'exitCode' | 'timedOut' | 'stdout' | 'stderr'>,
  timeoutSeconds: number,
) {
  const ended = result.timedOut
    ? `timed out after ${timeoutSeconds}s`
    : `exited ${result.exitCode}`
  const lines = [result.stderr, result.stdout].map((text) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== ''),
  )
  // A build's first error line names its cause; the lines after it are
  // usually its tool's advice. Without one, the last line it wrote.
  const said =
    lines.flat().find((line) => FIRST_ERROR.test(line)) ??
    lines.map((each) => each.at(-1)).find((line) => line !== undefined)
  const quoted = said ? `: ${said.slice(0, QUOTED_OUTPUT_CHARS)}` : ''
  return new SandboxError(
    'not_running',
    `The stack preparation command ${ended}${quoted}`,
  )
}

type Builtin = NonNullable<ReturnType<typeof builtinProject>>
export type StoredStack = Pick<Builtin, 'workdir' | 'files' | 'run' | 'start'> &
  Partial<Pick<Builtin, 'ready' | 'preview'>> & {
    serviceEntrypoint?: string[]
    imported?: boolean
  }
type Template = {
  id: string
  name: string
  spare_ports: number | null
  stack: Pick<StoredStack, 'start' | 'preview' | 'serviceEntrypoint'> | null
}
export type StackPreparation = (
  plan: StoredStack,
  id: string,
  project: string,
) => Promise<void>
type Service = 'postgres' | 'redis'

function storedTemplate(db: Db, project: string, name: string) {
  return one<Template>(
    db,
    sql`SELECT id,name,(spec->>'sparePorts')::int AS spare_ports,
      CASE WHEN stack IS NOT NULL THEN jsonb_build_object('start',stack->'start','preview',stack->'preview','serviceEntrypoint',stack->'serviceEntrypoint') END AS stack
    FROM templates WHERE project=${project} AND (id=${name} OR name=${name}) ORDER BY (id=${name}) DESC LIMIT 1`,
  )
}

function composeBuiltin(base: Builtin, service?: Service) {
  const bundled =
    'serviceEntrypoint' in base ? base.serviceEntrypoint : undefined
  const recipe =
    service && !bundled ? composeStackService(base, service) : undefined
  if (service && !recipe)
    throw new SandboxError(
      'invalid_request',
      'Choose a compatible stack without an existing service',
    )
  const {
    from,
    isolation,
    units,
    env,
    workdir,
    files,
    run,
    ready,
    start,
    preview,
  } = recipe?.plan ?? base
  const spec = makeSchema.parse({
    image: from,
    isolation,
    units,
    env,
    workdir,
    entrypoint: SDK_DEFAULTS.entrypoint,
    ...('sparePorts' in base ? { sparePorts: base.sparePorts } : {}),
    ...('user' in base ? { user: base.user } : {}),
    ...('require' in base ? { require: base.require } : {}),
  })
  return {
    spec,
    stack: {
      workdir,
      files,
      run,
      ready,
      start,
      preview,
      serviceEntrypoint: recipe?.entrypoint ?? bundled,
    },
  }
}

export async function enrollStack(
  db: Db,
  project: string,
  name: string,
  services?: readonly Service[],
) {
  const service = services?.[0]
  const existing = await storedTemplate(db, project, name)
  if (existing && !service) return existing
  const sourceName = existing?.name ?? name
  const version =
    existing && service ? await importedVersion(db, project, existing.id) : null
  if (service && existing && !version && !existing.stack)
    throw new SandboxError(
      'invalid_request',
      'Publish a template version with its application before adding a service',
    )
  const base = version ? undefined : builtinProject(sourceName)
  if (!version && !base) {
    if (existing)
      throw new SandboxError(
        'invalid_request',
        'Choose a compatible stack without an existing service',
      )
    return null
  }
  // Published versions are immutable. A rebuild gets a distinct warm copy, even for a catalog name.
  const storedName = service
    ? `${sourceName}${version ? `@${version.version}` : ''}+${service}`
    : sourceName
  if (service) {
    const existingVariant = await storedTemplate(db, project, storedName)
    if (existingVariant) return existingVariant
  }
  const prepared =
    version && service
      ? composeImported(sourceName, version, service)
      : base && composeBuiltin(base, service)
  if (!prepared) return null
  await db.execute(sql`INSERT INTO templates(id,project,name,spec,stack)
    VALUES (${randomUUID()},${project},${storedName},${jsonb(prepared.spec)},${jsonb(prepared.stack)})
    ON CONFLICT(project,name) DO NOTHING`)
  return storedTemplate(db, project, storedName)
}

export function readyTemplateCopy(
  db: Db,
  id: string,
  region: string,
  local: boolean,
  node?: string,
) {
  return one<{ node: string; snapshot: string }>(
    db,
    sql`SELECT c.snapshot,c.node FROM template_copies c LEFT JOIN fleet_nodes n ON n.id::text=c.node
      WHERE c.template=${id} AND c.snapshot IS NOT NULL
      ${local ? sql`AND n.region_key=${region} AND n.lifecycle='active' AND n.duplicate_seen_at IS NULL` : sql``}
      ${node ? sql`AND c.node=${node}` : sql``}
      ORDER BY (n.region_key=${region}) DESC NULLS LAST, c.node LIMIT 1`,
  )
}

/**
 * Why a template has no ready copy: the tier it needs and, when no node serves that tier, what each
 * node offers and why the tier is off there. `local` reads the region alone, as `readyTemplateCopy`.
 */
export async function noReadyCopy(
  db: Db,
  id: string,
  region: string,
  local: boolean,
): Promise<SandboxError> {
  const template = await one<{ isolation: Isolation | null }>(
    db,
    sql`SELECT spec->>'isolation' AS isolation FROM templates WHERE id=${id}`,
  )
  const tier = template?.isolation
  if (!tier) return new SandboxError('no_room', 'Template has no ready copy')
  const nodes = await rows<{
    name: string
    features: string[]
    tiers_off: Record<string, TierOff>
  }>(
    db,
    sql`SELECT name,features,tiers_off FROM fleet_nodes
      WHERE lifecycle='active' AND duplicate_seen_at IS NULL
      ${local ? sql`AND region_key=${region}` : sql``} ORDER BY name`,
  )
  if (nodes.some((n) => nodeIsolations(n.features).includes(tier)))
    return new SandboxError(
      'no_room',
      `Template has no ready copy on the ${tier} tier yet`,
    )
  const why = nodes
    .map(
      (n) =>
        `${n.name}: ${tierRefusal(tier, nodeIsolations(n.features), n.tiers_off)}`,
    )
    .join('; ')
  return new SandboxError(
    'no_room',
    `No node can serve the ${tier} tier this template needs${why ? ` (${why})` : ''}`,
  )
}

export async function prepareStack(
  plan: StoredStack,
  id: string,
  project: string,
  boxes: Sandboxes,
  nodes: NodeClient,
) {
  const row = await boxes.record(id, project)
  if (!row.internal || row.state !== 'running' || !row.handle)
    throw new SandboxError(
      'not_running',
      'Stack preparation requires a running private builder',
    )
  const handle = row.handle
  const placement = decodeHandle(handle)
  const admission = boxes.projects ?? new ProjectAdmission(boxes.db)
  // These builders have no public route. Recheck the private copy and project limits before each node request.
  async function currentStep() {
    const copy = await one<{ expires_at: string | null }>(
      boxes.db,
      sql`
      SELECT b.expires_at FROM template_copies c JOIN templates t ON t.id=c.template
      JOIN sandboxes b ON b.id=c.sandbox AND b.project=t.project
      WHERE c.sandbox=${id} AND c.node=${placement.node} AND c.snapshot IS NULL
        AND t.project=${project} AND t.stack IS NOT NULL AND b.internal
        AND b.state='running' AND b.deleted_at IS NULL AND b.handle=${handle}`,
    )
    if (!copy)
      throw new SandboxError(
        'not_running',
        'Stack builder has no pending copy on its assigned node',
      )
    const { limits } = await admission.active(boxes.db, project)
    checkLimit(limits, 'maxExecTimeout', 0, 1)
    const expires = Math.min(
      ...[copy.expires_at, limits.expiresAt]
        .filter((v): v is string => v != null)
        .map((v) => new Date(v).getTime()),
    )
    const timeout = Math.min(
      SDK_DEFAULTS.templateStepTimeoutSeconds,
      limits.maxExecTimeout ?? Infinity,
      Math.floor((expires - Date.now()) / SECOND_MS),
    )
    if (timeout < 1) throw new SandboxError('gone', 'Stack builder expired')
    const node = await boxes.engine.home(handle)
    if (!node)
      throw new SandboxError('not_running', 'Stack builder has no local node')
    return { node, timeout }
  }
  const execute = async (command: string[], refusal?: SandboxError) => {
    const { node, timeout } = await currentStep()
    await boxes.touch(id)
    const result = await nodes.call<ExecResponse>(
      node,
      'POST',
      `/v1/workloads/${id}/exec`,
      {
        epoch: placement.epoch,
        body: { command, timeoutSeconds: timeout },
        timeoutMs: (timeout + 5) * SECOND_MS,
      },
    )
    if (result.exitCode !== 0 || result.timedOut)
      throw refusal ?? preparationFailure(result, timeout)
  }
  if (plan.imported)
    await execute(
      claimServiceDirectory(plan.workdir, id),
      new SandboxError(
        'invalid_request',
        'The imported template needs a writable, unused .hermitbox/services directory',
      ),
    )
  const directories = new Set(
    Object.keys(plan.files)
      .filter((path) => path.includes('/'))
      .map((path) => path.slice(0, path.lastIndexOf('/'))),
  )
  if (directories.size)
    await execute([
      'mkdir',
      '-p',
      '--',
      ...[...directories].map((path) => `${plan.workdir}/${path}`),
    ])
  for (const [file, contents] of Object.entries(plan.files)) {
    const { node, timeout } = await currentStep()
    const response = await nodes.transfer(
      node,
      'PUT',
      `/v1/workloads/${id}/files/content?${new URLSearchParams({ path: file })}`,
      {
        epoch: placement.epoch,
        signal: AbortSignal.timeout(timeout * SECOND_MS),
        body: new Response(contents).body ?? undefined,
      },
    )
    await response.body?.cancel()
    if (!response.ok)
      throw new SandboxError(
        'not_running',
        'The stack builder refused a project file',
      )
  }
  for (const command of plan.ready ? [...plan.run, plan.ready] : plan.run) {
    await execute([
      'sh',
      '-c',
      'cd "$1" && exec sh -c "$2"',
      'hermitbox-stack',
      plan.workdir,
      command,
    ])
  }
}
