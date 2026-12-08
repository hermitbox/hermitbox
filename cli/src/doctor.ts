// SPDX-License-Identifier: AGPL-3.0-only
/** Display measured tiers with the caller's own managed configuration when it can be found.
 * The daemon owns probing and formatting; this command never starts services or changes state. */
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { hostProbe, probeBinary } from '../../deploy/host-probe.ts'
import { IMAGE_NODE_CONFIG } from '../../deploy/image-state.ts'
import { privateDirectory, stateRoot } from '../../deploy/local-layout.ts'
import { styleFor } from './brand.ts'
import { applyFixes, fixesFor } from './doctor-fix.ts'
import { doctorMetrics } from './doctor-metrics.ts'
import { applicable, doctorLines } from './doctor-view.ts'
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
    } catch (error) {
      console.error(
        'Could not inspect managed node configuration:',
        error instanceof Error ? error.name : 'error',
      )
    }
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

/** The flags `doctor` reads; `--fleet` and `--metrics` go to `doctor-metrics.ts`. */
export const DOCTOR_FLAGS = [
  '--fleet',
  '--metrics',
  '--json',
  '--verbose',
  '--fix',
] as const
const has = (args: string[], name: (typeof DOCTOR_FLAGS)[number]) =>
  args.includes(name)

/** The hermitboxd whose probe `doctor` reads, or undefined on a host without one. */
function doctorBinary() {
  return (
    probeBinary() ??
    ['/usr/local/bin/hermitboxd'].find((path) => existsSync(path))
  )
}

/** What turns this host's container tier on, in its own probe's words, for a client of an API
 * on this host; undefined when the API is elsewhere (this host's probe would name the wrong
 * one), there is no hermitboxd here, or the tier is on. */
export async function containerAction(apiUrl: string) {
  const host = new URL(apiUrl).hostname
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return
  const binary = doctorBinary()
  if (!binary) return
  const probe = await hostProbe(binary, process.env, configuredNode())
  const tier = probe.tiers.container
  if (tier?.state === 'on') return
  return tier?.action || probe.capabilities['docker-user']?.action || undefined
}

export async function doctor(args: string[]) {
  if (has(args, '--fleet') || has(args, '--metrics')) return doctorMetrics(args)
  if (
    args.some(
      (argument) => !['--json', '--verbose', '--fix'].includes(argument),
    ) ||
    (has(args, '--fix') && args.length > 1)
  )
    throw new Error(
      'Usage: hermitbox doctor [--fleet | --metrics <url>] [--json | --verbose | --fix]',
    )
  const binary = doctorBinary()
  if (!binary)
    throw new Error(
      'hermitboxd is missing; install Hermitbox on this host before running hermitbox doctor',
    )
  const config = configuredNode()
  // The server preset's node runs as the system's service under root.
  const server =
    process.getuid?.() === 0 && config === '/etc/hermitboxd/hermitboxd.toml'
  if (has(args, '--fix')) {
    const style = styleFor(process.stdout)
    const probe = applicable(
      await hostProbe(binary, process.env, config),
      server,
    )
    const lines = await applyFixes(fixesFor(probe), style)
    if (lines.length) console.log(lines.join('\n'))
    return
  }
  // A person at a terminal gets the measurements grouped; anything else gets the probe's own.
  if (!has(args, '--json') && !has(args, '--verbose') && process.stdout.isTTY) {
    const probe = applicable(
      await hostProbe(binary, process.env, config),
      server,
    )
    console.log(doctorLines(probe, styleFor(process.stdout)).join('\n'))
    return
  }
  const child = Bun.spawn(
    [
      binary,
      'probe',
      ...(has(args, '--json') ? ['--json'] : []),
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
