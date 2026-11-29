// SPDX-License-Identifier: AGPL-3.0-only
/** Add a fork-local service to the recorded, project-owned snapshot of a published code template. */
import { sql } from 'drizzle-orm'
import { composeStackService } from '../../templates/stacks/services/compose.ts'
import { makeSchema } from './api-schemas.ts'
import type { Db } from './database.ts'
import { SandboxError, type SandboxSpec } from './sandboxes.ts'
import { SDK_DEFAULTS } from './sdk-defaults.ts'
import { one } from './sql.ts'

export async function importedVersion(
  db: Db,
  project: string,
  template: string,
) {
  return one<{
    version: number
    snapshot: string
    start: string | null
    preview: SandboxSpec['templatePreview'] | null
    image: string
    isolation: SandboxSpec['isolation']
    mount: string
    network: SandboxSpec['network']
    spare_ports: number | null
  }>(
    db,
    sql`SELECT v.version,v.snapshot,v.start,v.preview,s.spec->>'image' AS image,
      s.spec->>'isolation' AS isolation,s.spec->'storage'->>'mountPath' AS mount,
      s.spec->>'network' AS network,(s.spec->>'sparePorts')::int AS spare_ports
    FROM template_versions v JOIN templates t ON t.id=v.template
    JOIN sandbox_snapshots s ON s.id=v.snapshot AND s.deleted_at IS NULL
    JOIN sandboxes b ON b.id=s.sandbox AND b.project=t.project
    WHERE t.id=${template} AND t.project=${project} ORDER BY v.version DESC LIMIT 1`,
  )
}

export function composeImported(
  name: string,
  version: NonNullable<Awaited<ReturnType<typeof importedVersion>>>,
  service: 'postgres' | 'redis',
) {
  if (!version.start)
    throw new SandboxError(
      'invalid_request',
      'A service needs a template with an application start command',
    )
  if (
    version.mount !== '/data' ||
    (version.isolation !== 'container' && version.isolation !== 'gvisor')
  )
    throw new SandboxError(
      'invalid_request',
      'Services require an image-based template with /data storage',
    )
  const composed = composeStackService(
    {
      name,
      from: version.image,
      start: version.start,
      env: {},
      files: {},
      run: [],
    },
    service,
  )
  if (!composed)
    throw new SandboxError(
      'invalid_request',
      'The imported template image has no compatible service runtime',
    )
  const { plan, entrypoint } = composed
  return {
    spec: makeSchema.parse({
      snapshot: version.snapshot,
      isolation: version.isolation,
      network: version.network,
      sparePorts: version.spare_ports ?? undefined,
      env: plan.env,
      entrypoint: SDK_DEFAULTS.entrypoint,
    }),
    stack: {
      imported: true,
      workdir: '/data',
      files: plan.files,
      run: plan.run,
      start: plan.start,
      preview: version.preview ?? undefined,
      serviceEntrypoint: entrypoint,
    },
  }
}

/** A retry may write its own service files. A new builder leaves an existing project's directory alone. */
export function claimServiceDirectory(workdir: string, builder: string) {
  return [
    'sh',
    '-ec',
    [
      'cd "$1"',
      'test ! -L .hermitbox && mkdir -p .hermitbox || exit 1',
      'if test -e .hermitbox/services || test -L .hermitbox/services; then',
      '  test ! -L .hermitbox/services && test -d .hermitbox/services && test "$(cat .hermitbox/services/.builder 2>/dev/null)" = "$2"',
      'else',
      '  stage=$(mktemp -d .hermitbox/.service-XXXXXX)',
      '  trap \'rm -rf "$stage"\' EXIT',
      '  printf "%s\\n" "$2" > "$stage/.builder"',
      '  chmod 755 "$stage"',
      '  mv -T "$stage" .hermitbox/services',
      'fi',
    ].join('\n'),
    'hermitbox-stack',
    workdir,
    builder,
  ]
}
