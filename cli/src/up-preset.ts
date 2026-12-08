// SPDX-License-Identifier: AGPL-3.0-only
/** Choose a host preset without changing the host. Backend selection and its guarantees stay
 * with the node; this only chooses how the same release programs are installed. */
import { existsSync } from 'node:fs'
import { releasedFor } from '../../control/src/bundle-release.ts'
import { containerContext } from '../../deploy/host-context.ts'
import type { HostProbe } from '../../deploy/host-probe.ts'

export const PRESETS = ['user', 'container', 'server', 'node'] as const
export type Preset = (typeof PRESETS)[number]
/** The presets with a local bundle, which `down` and `upgrade` serve. */
export const LOCAL_PRESETS = ['user', 'container'] as const satisfies Preset[]
/** The flags `up` reads, on any preset. */
export const UP_FLAGS = [
  '--preset',
  '--check',
  '--domain',
  '--image',
  '--allow-image',
  '--from-dir',
] as const
/** The installer's own flags for `up`, never a person's. */
export const UP_INTERNAL_FLAGS = ['--preflight', '--run-installed'] as const
/** The flags `down` and `upgrade` read. */
export const DOWN_FLAGS = ['--preset', '--purge'] as const
export const UPGRADE_FLAGS = ['--preset', '--from-dir', '--channel'] as const
export function selectPreset(
  override: string | undefined,
  facts = {
    uid: process.getuid?.(),
    container: containerContext(),
    systemd: existsSync('/run/systemd/system'),
  },
): Preset {
  if (override) {
    if (!PRESETS.includes(override as Preset))
      throw new Error('--preset must be user, container, server or node')
    return override as Preset
  }
  if (facts.uid !== 0) return 'user'
  if (facts.container) return 'container'
  if (facts.systemd) return 'server'
  throw new Error(
    'Root without a container or systemd cannot start embedded PostgreSQL. Run this command as an ordinary user for the user preset',
  )
}
/** A server-only flag named on a preset that would drop it: refused, never ignored. */
export function presetFlagProblem(
  preset: Preset,
  named: { domain: boolean; image: boolean },
): string | undefined {
  if (named.domain && preset !== 'server' && !named.image)
    return `--domain is for the server preset, and this host takes the ${preset} preset. Run it as root on a systemd host, or name --preset server`
}
export function localProblem(
  preset: Preset,
  probe: HostProbe,
  filesystem: boolean,
  tier = 'process',
): string | undefined {
  if (process.platform !== 'linux')
    return 'Linux is required; run Hermitbox on a Linux host'
  if (!releasedFor(probe.architecture))
    return `This release is built for x86_64 and aarch64; detected ${probe.architecture}`
  if (preset === 'user' && process.getuid?.() === 0)
    return 'The user preset needs an ordinary user; run this command without sudo'
  if (tier === 'process' && !filesystem)
    return 'Process tier requires fully enforceable Landlock ABI 3; enable Landlock in the kernel and permit its syscalls, or run Hermitbox on a host that provides it'
  if (
    process.getuid?.() === 0 &&
    probe.capabilities['separate-users']?.state !== 'on'
  )
    return 'Embedded PostgreSQL cannot run as root: allow SETUID and SETGID for the container service user, or run this command as an ordinary user'
}
