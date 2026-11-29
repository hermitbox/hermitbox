// SPDX-License-Identifier: AGPL-3.0-only
/** The daemon's probe document for installation and startup summaries. This does not infer
 * sandbox guarantees: only the serving node and placement can promise those. */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SECOND_MS } from '../control/src/durations.ts'

export type HostProbe = {
  architecture: string
  cLibrary: string
  landlockAbi: number | null
  tiers: Record<
    string,
    { state: 'on' | 'off' | 'unknown'; evidence: string; action: string }
  >
  capabilities: Record<
    string,
    { state: 'on' | 'off' | 'unknown'; evidence: string; action: string }
  >
}
export function probeBinary() {
  return (
    process.env.HERMITBOX_HERMITBOXD_BIN ??
    [
      process.env.HERMITBOX_BUNDLE_DIR &&
        join(process.env.HERMITBOX_BUNDLE_DIR, 'bin/hermitboxd'),
      join(dirname(process.execPath), 'hermitboxd'),
      Bun.which('hermitboxd'),
      '/opt/hermitbox/hermitboxd',
    ].find((path): path is string => Boolean(path && existsSync(path)))
  )
}
export async function hostProbe(
  binary: string,
  env = process.env,
  config?: string,
): Promise<HostProbe> {
  const child = Bun.spawn(
    [binary, 'probe', '--json', ...(config ? ['--config', config] : [])],
    {
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const timer = setTimeout(() => child.kill('SIGKILL'), 30 * SECOND_MS)
  try {
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exit)
      throw new Error(
        `Host probe failed (exit ${exit}): ${stderr.trim().slice(-2048) || 'no diagnostic output'}; check executable and host permissions`,
      )
    return JSON.parse(stdout) as HostProbe
  } finally {
    clearTimeout(timer)
  }
}
export function capabilitySummary(probe: HostProbe) {
  return Object.fromEntries(
    Object.entries(probe.capabilities).map(([name, capability]) => [
      name,
      capability.state === 'on' ? { state: 'on' } : capability,
    ]),
  )
}
