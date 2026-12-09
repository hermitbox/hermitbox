// SPDX-License-Identifier: AGPL-3.0-only
/** Owner-only installation records and process identity. No deletion or signalling occurs
 * until a managed process and its original start time have both been verified. */
import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { GUARANTEES, type Guarantee } from '../../control/src/guarantees.ts'
import {
  type IsolationDefault,
  isIsolationDefault,
} from '../../control/src/isolation.ts'
import {
  isReleaseVersion,
  type ReleaseChannel,
} from '../../control/src/release-version.ts'
import type { ImageRuntime } from '../../deploy/image-tier.ts'
import { createPrivateFile, readOwnedJson } from '../../deploy/private-file.ts'
import {
  type ProcessLimits,
  processStart,
} from '../../deploy/supervisor-process.ts'
import { type ProfileRecord, validProfile } from './up-local-profile.ts'
import type { LocalPaths } from './up-paths.ts'

export { readOwnedJson, readOwnedText } from '../../deploy/private-file.ts'

export type LocalInstallation = {
  version: string
  digest: string
  bundle: string
  preset: 'user' | 'container'
  tier: Exclude<ImageRuntime, 'auto'>
  runtime: ImageRuntime
  engineSocket?: string
  defaultIsolation?: IsolationDefault
  channel?: ReleaseChannel
  apiUrl: string
  clientConfig: string
  paths: LocalPaths
  userUnit: boolean
  // Identifies the latest activation allowed to fall back to foreground supervision.
  pendingUserUnit?: string
  enabledLinger: boolean
  profiles?: ProfileRecord[]
  require?: Guarantee[]
}
export function readInstallation(paths: LocalPaths) {
  const record = readOwnedJson<LocalInstallation>(
    join(paths.config, 'installation.json'),
  )
  if (!record) return
  const below =
    typeof record.bundle === 'string'
      ? relative(join(paths.data, 'releases'), record.bundle)
      : '..'
  if (
    !below ||
    below === '..' ||
    below.startsWith(`..${sep}`) ||
    isAbsolute(below) ||
    !['user', 'container'].includes(record.preset) ||
    !['process', 'wasm', 'container'].includes(record.tier) ||
    (record.runtime !== 'auto' && record.runtime !== record.tier) ||
    (record.engineSocket !== undefined &&
      (typeof record.engineSocket !== 'string' ||
        !isAbsolute(record.engineSocket) ||
        /[\0\r\n]/.test(record.engineSocket))) ||
    (record.defaultIsolation !== undefined &&
      !isIsolationDefault(record.defaultIsolation)) ||
    (record.channel !== undefined &&
      record.channel !== 'stable' &&
      record.channel !== 'nightly') ||
    !/^[a-f0-9]{64}$/.test(record.digest) ||
    typeof record.version !== 'string' ||
    !isReleaseVersion(record.version) ||
    JSON.stringify(record.paths) !== JSON.stringify(paths) ||
    record.clientConfig !== paths.client ||
    (record.pendingUserUnit !== undefined &&
      typeof record.pendingUserUnit !== 'string') ||
    (record.require !== undefined &&
      (!Array.isArray(record.require) ||
        !record.require.every((name) => GUARANTEES.includes(name)))) ||
    (record.profiles !== undefined &&
      (!Array.isArray(record.profiles) ||
        !record.profiles.every((profile) => validProfile(profile, paths.home))))
  )
    throw new Error(
      'Invalid managed installation; keep its state and inspect installation.json',
    )
  return record
}
export function writeInstallation(record: LocalInstallation) {
  createPrivateFile(
    join(record.paths.config, 'installation.json'),
    `${JSON.stringify(record)}\n`,
    true,
  )
}
export function clearPendingUserUnit(record: LocalInstallation) {
  if (record.pendingUserUnit) {
    delete record.pendingUserUnit
    writeInstallation(record)
  }
}
// A later lifecycle operation takes ownership even if its own preparation or stop fails.
export function supersedePendingUserUnit(record: LocalInstallation) {
  if (!record.pendingUserUnit) return
  if (supervisor(record)?.ready) delete record.pendingUserUnit
  else record.pendingUserUnit = crypto.randomUUID()
  writeInstallation(record)
}
export function supervisor(record: LocalInstallation) {
  const identity = readOwnedJson<{
    pid: number
    start: string
    bundle: string
    state: string
    ready: boolean
    controlPort?: number
    operatorPort?: number
    processLimits?: ProcessLimits
  }>(join(record.paths.runtime, 'supervisor.json'))
  if (
    !identity ||
    !Number.isSafeInteger(identity.pid) ||
    identity.pid <= 0 ||
    identity.start !== processStart(identity.pid) ||
    identity.bundle !== record.bundle ||
    identity.state !== record.paths.state
  )
    return
  let argv: string[]
  try {
    argv = readFileSync(`/proc/${identity.pid}/cmdline`, 'utf8').split('\0')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!argv.includes(join(record.bundle, 'bin/hermitbox-image.real')))
    throw new Error('Supervisor process identity differs; no signal was sent')
  return identity
}
