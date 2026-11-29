// SPDX-License-Identifier: AGPL-3.0-only
/** Select an unattended installation preset. Local bundles and system-wide provisioning
 * have separate lifecycles; check mode never downloads or writes configuration. */
import { existsSync } from 'node:fs'
import { RELEASE_MACHINES } from '../../control/src/bundle-release.ts'
import { probeBinary } from '../../deploy/host-probe.ts'
import { joinHost, joinTokenFromEnvironment } from './join.ts'
import { flags } from './sandbox.ts'
import { dnsDomain } from './up-acme-config.ts'
import { checkHostRuntime } from './up-host.ts'
import { localPaths, runInstalled, upLocal } from './up-local.ts'
import { inspectLocal } from './up-local-check.ts'
import { localRequirements } from './up-local-policy.ts'
import { readInstallation } from './up-local-record.ts'
import { selectPreset, UP_FLAGS, UP_INTERNAL_FLAGS } from './up-preset.ts'
import { upPlan, up as upServer } from './up-server.ts'

const flag = flags([...UP_FLAGS, ...UP_INTERNAL_FLAGS])

export { runInstallCommand, upPlan } from './up-server.ts'

function nodeImageArgs(value: string | undefined): string[] {
  if (!value) return []
  const entries = value.split(',').map((entry) => entry.trim())
  if (
    entries.some((entry) => !entry || entry.startsWith('-') || /\s/.test(entry))
  )
    throw new Error(
      'HERMITBOX_NODE_ALLOW_IMAGES expects comma-separated image prefixes or digests',
    )
  return entries.flatMap((entry) => ['--allow-image', entry])
}

export async function up(args: string[]) {
  const preset = selectPreset(flag.value(args, '--preset'))
  const imageArgs =
    preset === 'node'
      ? nodeImageArgs(process.env.HERMITBOX_NODE_ALLOW_IMAGES)
      : []
  if (flag.has(args, '--preflight')) {
    localRequirements()
    if (preset === 'server') {
      const plan = upPlan(
        dnsDomain(
          flag.value(args, '--domain') ??
            process.env.HERMITBOX_DOMAIN ??
            'localhost',
        ),
      )
      if (
        !plan.linux ||
        !plan.root ||
        !plan.systemd ||
        !(plan.architecture in RELEASE_MACHINES)
      )
        throw new Error(
          'Server preset requires Linux on x86_64 or aarch64, root and systemd',
        )
      checkHostRuntime()
    } else if (preset !== 'node')
      await inspectLocal(preset, {
        installation: readInstallation(localPaths(preset)),
      })
    return
  }
  if (flag.has(args, '--check')) {
    if (preset === 'server' || flag.has(args, '--image'))
      return { preset, ...(await upServer(args)) }
    const paths = localPaths(preset)
    let checked: unknown
    try {
      checked = probeBinary()
        ? await inspectLocal(preset, { installation: readInstallation(paths) })
        : {
            requirement:
              'Install the signed release bootstrap to measure backend availability',
          }
    } catch (error) {
      checked = {
        requirement:
          error instanceof Error ? error.message : 'Host probe failed',
      }
    }
    return {
      ...upPlan(flag.value(args, '--domain') ?? 'localhost'),
      preset,
      paths,
      require: localRequirements(readInstallation(paths)?.require),
      probe: checked,
      changes: false,
    }
  }
  if (preset === 'server' || flag.has(args, '--image'))
    return await upServer(args)
  if (preset === 'node') {
    return await joinHost(joinTokenFromEnvironment(), { args: imageArgs })
  }
  if (flag.has(args, '--run-installed')) return await runInstalled(preset)
  if (!existsSync(process.env.HERMITBOX_BUNDLE_DIR ?? '') && !probeBinary())
    throw new Error(
      'Install the release bootstrap with the one-line installer before hermitbox up',
    )
  return await upLocal(args, preset)
}
