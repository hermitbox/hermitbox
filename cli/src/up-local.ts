// SPDX-License-Identifier: AGPL-3.0-only
/** Install or resume the shared supervisor on a host. Release staging precedes activation;
 * the short lifecycle transaction never spans a foreground supervisor's lifetime. */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { HTTP_FRONT_PORT } from '../../control/src/edge-headers.ts'
import {
  compareReleaseVersion,
  isNightlyVersion,
} from '../../control/src/release-version.ts'
import {
  newerRelease,
  type ReleaseChannel,
  selectedRelease,
} from './bundle-download.ts'
import {
  type BundleMetadata,
  retainBundle,
  stageBundle,
} from './bundle-install.ts'
import { streamProgress } from './progress.ts'
import { flags } from './sandbox.ts'
import {
  activateCli,
  localDirectories,
  localSummary,
} from './up-local-activate.ts'
import { inspectLocal } from './up-local-check.ts'
import { acquireLifecycle } from './up-local-lock.ts'
import { configuredPort, localPort } from './up-local-network.ts'
import { localIsolation, localRequirements } from './up-local-policy.ts'
import {
  followLocal,
  launchBackground,
  launchLocal,
  localReady,
  stopLocal,
} from './up-local-process.ts'
import { installProfiles } from './up-local-profile.ts'
import {
  clearPendingUserUnit,
  type LocalInstallation,
  readInstallation,
  readOwnedText,
  supersedePendingUserUnit,
  supervisor,
  writeInstallation,
} from './up-local-record.ts'
import { containerPaths, userPaths } from './up-paths.ts'
import { type Preset, UP_FLAGS } from './up-preset.ts'
import { announce } from './up-summary.ts'
import {
  BACKGROUND,
  prepareUserUnit,
  startUserUnit,
  stopUserUnit,
  userUnit,
} from './up-user-unit.ts'

const flag = flags(UP_FLAGS)

export function localPaths(preset: Preset) {
  return preset === 'user' ? userPaths() : containerPaths()
}
export async function runInstalled(preset: Preset) {
  const paths = localPaths(preset)
  if (!existsSync(join(paths.config, 'installation.json')))
    throw new Error('No managed installation; run hermitbox up')
  const unlock = acquireLifecycle(paths.operation)
  let child: Bun.Subprocess | undefined
  try {
    const record = readInstallation(paths)
    if (!record) throw new Error('No managed installation; run hermitbox up')
    if (supervisor(record)) throw new Error('Hermitbox is already running')
    localDirectories(paths)
    child = launchLocal(record)
    await localReady(record, child)
    clearPendingUserUnit(record)
  } catch (error) {
    child?.kill('SIGTERM')
    throw error
  } finally {
    unlock()
  }
  await followLocal(child)
}
// Called under the lifecycle lock. Repeated starts can use the same retained bundle.
async function releaseUnitForForeground(
  expected: LocalInstallation,
  refusal: unknown,
) {
  const paths = expected.paths
  const current = readInstallation(paths)
  if (
    !current ||
    current.pendingUserUnit !== expected.pendingUserUnit ||
    !current.userUnit ||
    current.bundle !== expected.bundle ||
    supervisor(current) ||
    readOwnedText(paths.unit) !== userUnit(paths)
  )
    throw refusal
  // A failed enable --now may already have enabled the unit or queued a start.
  await stopUserUnit(paths, false)
  if (supervisor(current)) throw refusal
  current.userUnit = false
  delete current.pendingUserUnit
  writeInstallation(current)
  return current
}
export function shouldSwitchFromNightly(
  previous: Pick<LocalInstallation, 'version' | 'channel'> | undefined,
  offeredVersion: string | undefined,
  explicitChannel: ReleaseChannel | undefined,
): boolean {
  if (!previous || !offeredVersion) return false
  if (previous.channel !== 'nightly' && !isNightlyVersion(previous.version))
    return false
  if (isNightlyVersion(offeredVersion)) return false
  if (explicitChannel === 'stable') return true
  return (
    isNightlyVersion(previous.version) || offeredVersion !== previous.version
  )
}
export async function upLocal(
  args: string[],
  preset: 'user' | 'container',
  upgrading = false,
  explicitChannel?: ReleaseChannel,
) {
  const paths = localPaths(preset)
  const port = configuredPort()
  localRequirements()
  localIsolation()
  const observed = readInstallation(paths)
  announce(preset)
  const checking = streamProgress().step(
    'Checking this host',
    'Checked this host',
  )
  let initial = await inspectLocal(preset, { installation: observed })
  checking.done(initial.tier ? `${initial.tier} tier` : undefined)
  // This probe and all path checks finish before the first persistent mutation.
  mkdirSync(paths.home, { recursive: true, mode: 0o755 })
  let unlock = acquireLifecycle(paths.operation)
  let child: Bun.Subprocess | undefined
  // A background supervisor outlives this command, so a failed start must stop it here.
  let background: ReturnType<typeof launchBackground> | undefined
  let record: LocalInstallation | undefined
  let action =
    'Keep this foreground supervisor running; use a terminal multiplexer to keep it after logout'
  let startUnit = false
  try {
    const previous = readInstallation(paths)
    if (
      previous &&
      port !== undefined &&
      port !== Number(new URL(previous.apiUrl).port || HTTP_FRONT_PORT)
    )
      throw new Error(
        'The existing gateway port is immutable; migrate public API origins before changing it',
      )
    const require = localRequirements(previous?.require)
    const defaultIsolation = localIsolation(previous?.defaultIsolation)
    if (
      previous?.runtime !== observed?.runtime ||
      previous?.engineSocket !== observed?.engineSocket
    )
      initial = await inspectLocal(preset, { installation: previous })
    if (upgrading && !previous)
      throw new Error('No managed installation; run hermitbox up first')
    if (previous) supersedePendingUserUnit(previous)
    const source = flag.value(args, '--from-dir')
    // A CLI newer than the recorded release, such as the bootstrap the installer just put in
    // place, installs its own release: rerunning the install command upgrades.
    const offered =
      previous && !upgrading ? await selectedRelease(false, source) : undefined
    const switchingChannel = shouldSwitchFromNightly(
      previous,
      offered?.version,
      explicitChannel,
    )
    if (
      previous &&
      offered &&
      !switchingChannel &&
      !newerRelease(offered.version, previous.version)
    ) {
      const engineSocket =
        previous.engineSocket ??
        (previous.runtime === 'auto' ? initial.engineSocket : undefined)
      record = {
        ...previous,
        ...(engineSocket ? { engineSocket } : {}),
        require,
        defaultIsolation,
      }
      if (
        JSON.stringify(previous.require ?? []) !== JSON.stringify(require) ||
        JSON.stringify(previous.defaultIsolation) !==
          JSON.stringify(defaultIsolation) ||
        previous.engineSocket !== record.engineSocket
      ) {
        if (previous.userUnit) await stopUserUnit(paths, false)
        await stopLocal(previous)
        record.userUnit = false
        delete record.pendingUserUnit
      }
    } else {
      localDirectories(paths)
      const effectiveChannel: ReleaseChannel =
        explicitChannel ??
        (upgrading &&
        previous &&
        (previous.channel === 'nightly' || isNightlyVersion(previous.version))
          ? 'nightly'
          : 'stable')
      const selected =
        offered ?? (await selectedRelease(upgrading, source, effectiveChannel))
      if (
        previous &&
        upgrading &&
        !(
          (previous.channel === 'nightly' ||
            isNightlyVersion(previous.version)) &&
          effectiveChannel === 'stable' &&
          !isNightlyVersion(selected.version)
        ) &&
        compareReleaseVersion(selected.version, previous.version) < 0
      )
        throw new Error(
          `Refusing downgrade from ${previous.version} to ${selected.version}`,
        )
      const staged = await stageBundle(paths, { source, ...selected })
      const installing = streamProgress().step(
        'Installing Hermitbox',
        'Installed Hermitbox',
      )
      try {
        const checked = await inspectLocal(preset, {
          bundle: staged.unpacked,
          temporary: staged.temporary,
          installation: previous,
        })
        if (previous) {
          const old = JSON.parse(
            readFileSync(join(previous.bundle, 'bundle.json'), 'utf8'),
          ) as BundleMetadata
          if (old.postgres.major !== staged.metadata.postgres.major)
            throw new Error(
              'PostgreSQL major upgrades require an explicit database migration; current state was kept',
            )
        }
        const bundle = retainBundle(paths, staged)
        if (previous?.userUnit) await stopUserUnit(paths, false)
        if (previous) await stopLocal(previous)
        const channel: ReleaseChannel | undefined =
          isNightlyVersion(staged.metadata.version) ||
          (explicitChannel !== 'stable' && effectiveChannel === 'nightly')
            ? 'nightly'
            : undefined
        record = {
          version: staged.metadata.version,
          digest: staged.digest,
          bundle,
          preset,
          tier: checked.tier,
          ...(checked.engineSocket
            ? { engineSocket: checked.engineSocket }
            : {}),
          runtime: checked.runtime,
          ...(channel ? { channel } : {}),
          apiUrl:
            previous?.apiUrl ?? `http://127.0.0.1:${await localPort(port)}`,
          clientConfig: paths.client,
          paths,
          userUnit: false,
          enabledLinger: previous?.enabledLinger ?? false,
          profiles: previous?.profiles,
          require,
          defaultIsolation,
        }
        installing.done(
          `${staged.metadata.version} for ${staged.metadata.architecture}`,
        )
      } finally {
        rmSync(staged.temporary, { recursive: true, force: true })
      }
    }
    activateCli(record)
    if (supervisor(record)?.ready) {
      await localReady(record)
      await localSummary(
        record,
        record.userUnit ? 'systemctl --user status hermitbox' : action,
      )
      return
    }
    writeInstallation(record)
    if (preset === 'user') {
      record.profiles = installProfiles(paths, record.profiles)
      writeInstallation(record)
      const current = record
      const unit = await prepareUserUnit(
        paths,
        initial.probe,
        record.enabledLinger,
        () => {
          current.enabledLinger = true
          writeInstallation(current)
        },
      )
      if (record.userUnit && !unit.enabled)
        record = await releaseUnitForForeground(
          record,
          new Error(
            'Could not confirm the user unit can be stopped for foreground supervision',
          ),
        )
      record.userUnit = unit.enabled
      if (unit.enabled && (!previous?.userUnit || previous.pendingUserUnit))
        record.pendingUserUnit ??= crypto.randomUUID()
      record.enabledLinger = unit.enabledLinger
      action = unit.action
      startUnit = unit.enabled
    }
    writeInstallation(record)
    const starting = streamProgress().step(
      'Starting Hermitbox',
      'Started Hermitbox',
    )
    if (startUnit) {
      // The unit invokes runInstalled, which acquires its own lifecycle lock.
      unlock()
      try {
        await startUserUnit(paths)
      } catch (refusal) {
        if (!record.pendingUserUnit) throw refusal
        unlock = acquireLifecycle(paths.operation, 'existing')
        record = await releaseUnitForForeground(record, refusal)
        startUnit = false
        action = `The systemd user unit could not start, so Hermitbox runs in the background. ${BACKGROUND}`
      }
    }
    if (!startUnit && preset === 'user') {
      // No user unit supervises it: the supervisor runs in a session of its own and this
      // command returns, so the installer's one command ends and logging out leaves it running.
      background = launchBackground(record)
      await localReady(record, background)
      starting.done('in the background')
      await localSummary(record, action)
      return
    }
    if (!startUnit) child = launchLocal(record)
    await localReady(record, child)
    starting.done(startUnit ? 'as a systemd user service' : 'in the foreground')
    await localSummary(record, action)
  } catch (error) {
    child?.kill('SIGTERM')
    if (background?.exitCode === null) background.kill('SIGTERM')
    throw error
  } finally {
    unlock()
  }
  if (child) await followLocal(child)
}
