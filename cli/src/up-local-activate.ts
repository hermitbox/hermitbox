// SPDX-License-Identifier: AGPL-3.0-only
/** Activate only an authenticated release. Bootstrap shortcuts are atomic files pointing at
 * immutable bundles; sandbox state and older releases remain available across upgrades. */
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { containerContext } from '../../deploy/host-context.ts'
import { capabilitySummary, hostProbe } from '../../deploy/host-probe.ts'
import {
  createPrivateFile,
  IMAGE_NODE_CONFIG,
} from '../../deploy/image-state.ts'
import { readClientConfig } from './client-config.ts'
import { localEnvironment } from './up-local-process.ts'
import { type LocalInstallation, supervisor } from './up-local-record.ts'
import type { LocalPaths } from './up-paths.ts'
import { printSummary } from './up-summary.ts'

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
/** `path` as a person types it: below home with `~`, and quoted only where a shell needs it. */
function shellWord(path: string) {
  const home = homedir()
  const short = path.startsWith(`${home}/`)
    ? `~${path.slice(home.length)}`
    : path
  return /^~?[\w@%+=:,./-]+$/.test(short) ? short : shellQuote(path)
}
export function localDirectories(paths: LocalPaths) {
  for (const path of [
    paths.data,
    paths.config,
    paths.state,
    paths.cache,
    paths.runtime,
  ]) {
    const mode =
      process.getuid?.() === 0 && path === paths.data
        ? 0o755
        : process.getuid?.() === 0 && path === paths.runtime
          ? 0o711
          : 0o700
    mkdirSync(path, { recursive: true, mode })
    if (process.getuid?.() === 0) chmodSync(path, mode)
  }
}
export function activateCli(record: LocalInstallation) {
  const executable = join(record.paths.bootstrap, 'bin/hermitbox')
  const launcher = join(record.paths.bootstrap, 'bin/hermitboxd')
  mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 })
  createPrivateFile(
    launcher,
    readFileSync(join(record.bundle, 'bin/hermitboxd')),
    true,
    0o755,
  )
  const target = join(record.bundle, 'bin/hermitbox')
  const text = `#!/bin/sh\n# Managed hermitbox installation\nexec ${shellQuote(target)} "$@"\n`
  for (const path of [executable, record.paths.cli]) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    createPrivateFile(path, text, true, 0o755)
  }
}
export async function localSummary(record: LocalInstallation, action: string) {
  const saved = readClientConfig(record.clientConfig)
  if (!saved)
    throw new Error('The service did not save its private CLI credentials')
  const configured = join(record.paths.config, IMAGE_NODE_CONFIG)
  const probe = await hostProbe(
    join(record.bundle, 'bin/hermitboxd'),
    localEnvironment(record),
    existsSync(configured) ? configured : undefined,
  )
  const tiers =
    record.runtime === 'auto'
      ? Object.entries(probe.tiers)
          .filter(
            ([tier, value]) =>
              value.state === 'on' &&
              (tier !== 'container' || !containerContext()),
          )
          .map(([tier]) => tier)
      : [record.tier]
  const capabilities = capabilitySummary(probe)
  const running = supervisor(record)
  const limits = running?.ready === true ? running.processLimits : undefined
  const memory = limits?.['memory-limit']
  const cpu = limits?.['cpu-limit']
  if (typeof memory !== 'boolean' || typeof cpu !== 'boolean') {
    capabilities['process-limits'] = {
      state: 'unknown',
      evidence: 'The running service has no recorded process limit evidence',
      action: 'See docs/reference/process-tier.md for process limit support',
    }
  } else if (memory && cpu) {
    capabilities['process-limits'] = { state: 'on' }
  } else {
    const missing = [
      memory ? undefined : 'memory-limit',
      cpu ? undefined : 'cpu-limit',
    ].filter(Boolean)
    capabilities['process-limits'] = {
      state: 'off',
      evidence: `The running process tier did not announce ${missing.join(' or ')}`,
      action: 'Check cgroup delegation for the managed service',
    }
  }
  const caution =
    record.preset === 'user' && tiers.includes('process')
      ? 'Process sandboxes share your user. Use them for work you trust.'
      : undefined
  const next = `${shellWord(record.paths.cli)} run -- echo hello`
  if (
    printSummary({
      version: record.version,
      preset: record.preset,
      apiUrl: record.apiUrl,
      tiers,
      probe,
      limits: tiers.includes('process')
        ? capabilities['process-limits']
        : undefined,
      credentialPath: record.clientConfig,
      supervision: action,
      caution,
      next: [next],
    })
  )
    return
  console.log(
    JSON.stringify(
      {
        version: record.version,
        preset: record.preset,
        apiUrl: record.apiUrl,
        tiers,
        require: record.require ?? [],
        ...(record.defaultIsolation
          ? { defaultIsolation: record.defaultIsolation }
          : {}),
        capabilities,
        credentialPath: record.clientConfig,
        supervision: action,
      },
      null,
      2,
    ),
  )
  if (caution) console.log(caution)
  console.log(`${shellQuote(record.paths.cli)} run -- echo hello`)
}
