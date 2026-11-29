// SPDX-License-Identifier: AGPL-3.0-only
/** Display measured tiers with the caller's own managed configuration when it can be found.
 * The daemon owns probing and formatting; this command never starts services or changes state. */
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { probeBinary } from '../../deploy/host-probe.ts'
import { IMAGE_NODE_CONFIG } from '../../deploy/image-state.ts'
import { privateDirectory, stateRoot } from '../../deploy/local-layout.ts'
import { doctorMetrics } from './doctor-metrics.ts'
import { containerPaths } from './up-paths.ts'

function configuredNode() {
  const candidates = [
    process.env.HERMITBOX_LOCAL_CONFIG_DIR &&
      join(process.env.HERMITBOX_LOCAL_CONFIG_DIR, IMAGE_NODE_CONFIG),
    process.env.HERMITBOX_STATE_DIR &&
      join(
        privateDirectory(
          stateRoot(
            process.env.HERMITBOX_STATE_DIR,
            Boolean(process.env.HERMITBOX_LOCAL_PRESET),
          ),
        ),
        IMAGE_NODE_CONFIG,
      ),
    join(
      process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
      'hermitbox',
      IMAGE_NODE_CONFIG,
    ),
    // hermitboxd's documented system configuration, when it belongs to this caller.
    '/etc/hermitboxd/hermitboxd.toml',
  ]
  if (process.getuid?.() === 0) {
    try {
      candidates.unshift(join(containerPaths().config, IMAGE_NODE_CONFIG))
    } catch {}
  }
  return candidates.find((path) => {
    if (!path) return false
    try {
      const file = lstatSync(path),
        parent = lstatSync(dirname(path))
      return (
        file.isFile() &&
        !file.isSymbolicLink() &&
        file.uid === process.getuid?.() &&
        !(file.mode & 0o022) &&
        parent.isDirectory() &&
        !parent.isSymbolicLink() &&
        parent.uid === process.getuid?.() &&
        !(parent.mode & 0o022)
      )
    } catch {
      return false
    }
  })
}

export async function doctor(args: string[]) {
  if (args.includes('--fleet') || args.includes('--metrics'))
    return doctorMetrics(args)
  if (args.some((argument) => argument !== '--json'))
    throw new Error(
      'usage: hermitbox doctor [--fleet | --metrics URL] [--json]',
    )
  const binary =
    probeBinary() ??
    ['/usr/local/bin/hermitboxd'].find((path) => existsSync(path))
  if (!binary)
    throw new Error(
      'hermitboxd is missing; install hermitbox on this host before running hermitbox doctor',
    )
  const config = configuredNode()
  const child = Bun.spawn(
    [
      binary,
      'probe',
      ...(args.includes('--json') ? ['--json'] : []),
      ...(config ? ['--config', config] : []),
    ],
    {
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  if (await child.exited)
    throw new Error('The host probe failed; inspect the reported requirement')
}
