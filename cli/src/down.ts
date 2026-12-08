// SPDX-License-Identifier: AGPL-3.0-only
/** Stop a managed local installation before optional deletion. Runtime cleanup is delegated
 * to the node backend while its exclusive store lock prevents a concurrent daemon restart. */
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { flags } from './sandbox.ts'
import { localPaths } from './up-local.ts'
import { acquireLifecycle } from './up-local-lock.ts'
import { localEnvironment, stopLocal } from './up-local-process.ts'
import { removeProfiles } from './up-local-profile.ts'
import {
  clearPendingUserUnit,
  readInstallation,
  readOwnedText,
  supersedePendingUserUnit,
} from './up-local-record.ts'
import { DOWN_FLAGS, selectPreset } from './up-preset.ts'
import {
  disableUserLinger,
  reloadUserUnits,
  stopUserUnit,
} from './up-user-unit.ts'

const flag = flags(DOWN_FLAGS)

export async function down(args: string[]) {
  const preset = selectPreset(flag.value(args, '--preset'))
  if (preset !== 'user' && preset !== 'container')
    throw new Error(
      'For a server, stop its documented systemd units; automatic purge serves user and container presets',
    )
  const paths = localPaths(preset)
  if (!existsSync(join(paths.config, 'installation.json')))
    return { stopped: true, removed: [] }
  const unlock = acquireLifecycle(paths.operation)
  const removed: string[] = []
  try {
    const record = readInstallation(paths)
    if (!record) return { stopped: true, removed }
    supersedePendingUserUnit(record)
    const purge = flag.has(args, '--purge')
    if (record.userUnit) {
      await stopUserUnit(paths, purge && record.enabledLinger)
      if (record.pendingUserUnit) {
        record.userUnit = false
        clearPendingUserUnit(record)
      }
    } else if (purge && record.enabledLinger) await disableUserLinger()
    await stopLocal(record)
    const config = join(paths.config, 'hermitboxd.toml')
    if (existsSync(config)) {
      const child = Bun.spawn(
        [
          join(record.bundle, 'bin/hermitboxd'),
          'local-stop',
          '--config',
          config,
          ...(purge ? ['--purge'] : []),
        ],
        {
          env: localEnvironment(record),
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'pipe',
        },
      )
      const detail = await new Response(child.stderr).text()
      if (await child.exited)
        throw new Error(
          `Compute cleanup refused; state was kept: ${detail.slice(-2048)}`,
        )
    }
    if (!purge) return { stopped: true, state: paths.state, removed }
    // A profile that keeps lines of its own is edited, not removed, and is reported so.
    const profiles = removeProfiles(paths, record.profiles ?? [])
    removed.push(...profiles.removed)
    const shortcut = existsSync(paths.cli)
      ? readFileSync(paths.cli, 'utf8')
      : ''
    if (shortcut && !shortcut.includes('# Managed hermitbox installation'))
      throw new Error(
        'CLI shortcut was replaced; no installation files were removed',
      )
    const unit = readOwnedText(paths.unit)
    if (
      unit !== undefined &&
      !unit.startsWith('# Managed hermitbox user installation')
    )
      throw new Error(
        'User unit was replaced; no installation files were removed',
      )
    // The lifecycle lock is held until the end, wherever it is: a path that holds it (the
    // runtime directory, or the cache when the runtime is the same directory) is emptied around
    // it now and removed after it.
    const lockDir = dirname(paths.operation)
    const holdsLock = (path: string) =>
      lockDir === path || lockDir.startsWith(`${path}${sep}`)
    const remove = (path: string) => {
      if (!holdsLock(path)) {
        rmSync(path, { recursive: true, force: true })
        return
      }
      for (const entry of readdirSync(path)) {
        const child = join(path, entry)
        if (child !== paths.operation) remove(child)
      }
    }
    const targets = [
      ...new Set([
        paths.unit,
        paths.client,
        paths.cli,
        paths.runtime,
        paths.cache,
        paths.state,
        paths.config,
        paths.data,
        paths.bootstrap,
      ]),
    ]
    for (const path of targets) {
      if (existsSync(path)) {
        remove(path)
        removed.push(path)
      }
    }
    if (record.userUnit || removed.includes(paths.unit)) await reloadUserUnits()
    // Last mutation while still holding the old inode: no replacement lock can race deletion.
    rmSync(paths.operation)
    removed.push(paths.operation)
    // Then the emptied directories that held it, innermost first. One that a new operation's
    // lock already reoccupies stays.
    for (
      let directory = lockDir;
      targets.some(
        (path) => directory === path || directory.startsWith(`${path}${sep}`),
      );
      directory = dirname(directory)
    ) {
      try {
        rmdirSync(directory)
      } catch {
        break
      }
    }
    const fallbackRuntime = join(paths.home, '.cache/hermitbox-runtime')
    if (
      preset === 'user' &&
      dirname(paths.runtime) === fallbackRuntime &&
      existsSync(fallbackRuntime) &&
      readdirSync(fallbackRuntime).length === 0
    ) {
      rmdirSync(fallbackRuntime)
      removed.push(fallbackRuntime)
    }
    return {
      stopped: true,
      removed,
      ...(profiles.edited.length ? { edited: profiles.edited } : {}),
    }
  } finally {
    unlock()
  }
}
