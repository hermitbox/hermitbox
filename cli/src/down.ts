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
import { basename, dirname, join } from 'node:path'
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
import { disableUserLinger, stopUserUnit } from './up-user-unit.ts'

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
    removed.push(...removeProfiles(paths, record.profiles ?? []))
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
    // The runtime directory holds the lifecycle lock, so it goes last, below.
    for (const path of [
      ...new Set([
        paths.unit,
        paths.client,
        paths.cli,
        paths.cache,
        paths.state,
        paths.config,
        paths.data,
        paths.bootstrap,
      ]),
    ]) {
      if (existsSync(path)) {
        rmSync(path, { recursive: true, force: true })
        removed.push(path)
      }
    }
    const lock = basename(paths.operation)
    const lockInRuntime = dirname(paths.operation) === paths.runtime
    if (existsSync(paths.runtime)) {
      for (const entry of readdirSync(paths.runtime))
        if (!lockInRuntime || entry !== lock)
          rmSync(join(paths.runtime, entry), { recursive: true, force: true })
      if (!lockInRuntime) {
        rmSync(paths.runtime, { recursive: true, force: true })
        removed.push(paths.runtime)
      }
    }
    // Last mutation while still holding the old inode: no replacement lock can race deletion.
    rmSync(paths.operation)
    removed.push(paths.operation)
    if (lockInRuntime) {
      try {
        // Fails, leaving it, only if a new operation already made its lock there.
        rmdirSync(paths.runtime)
        removed.push(paths.runtime)
      } catch {}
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
    return { stopped: true, removed }
  } finally {
    unlock()
  }
}
