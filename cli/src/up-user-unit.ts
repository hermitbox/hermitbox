// SPDX-License-Identifier: AGPL-3.0-only
/** Optional user-manager supervision. Files remain under home; logind manages its own
 * explicitly enabled linger state. A refused noninteractive operation falls back to a background
 * supervisor. */
import { mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import type { HostProbe } from '../../deploy/host-probe.ts'
import { createPrivateFile } from '../../deploy/image-state.ts'
import { readOwnedText } from './up-local-record.ts'
import type { LocalPaths } from './up-paths.ts'

const MARKER = '# Managed hermitbox user installation'
/** What a background supervisor asks of its user, said in every summary that starts one. */
export const BACKGROUND =
  'It keeps running after you log out; after the machine restarts, run hermitbox up to start it again'
const quote = (value: string, executable = false) =>
  JSON.stringify(
    value.replaceAll('%', '%%').replaceAll('$', executable ? '$$' : '$'),
  )
export function userUnit(paths: LocalPaths) {
  const environment: Record<string, string> = {
    HOME: paths.home,
    XDG_DATA_HOME: dirname(paths.data),
    XDG_CONFIG_HOME: dirname(paths.config),
    XDG_STATE_HOME: dirname(paths.state),
    XDG_CACHE_HOME: dirname(paths.cache),
    HERMITBOX_CONFIG: paths.client,
    ...(process.env.XDG_RUNTIME_DIR
      ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
      : {}),
  }
  return `${MARKER}
[Unit]
Description=hermitbox personal sandbox service
[Service]
ExecStart=${quote(join(paths.bootstrap, 'bin/hermitbox'), true)} up --preset user --run-installed
${Object.entries(environment)
  .map(([key, value]) => `Environment=${quote(`${key}=${value}`)}`)
  .join('\n')}
Restart=on-failure
RestartSec=${(2 * SECOND_MS) / SECOND_MS}
KillMode=process
# Process sandboxes' memory, CPU and process limits (docs/reference/process-tier.md): this unit's cgroup is
# hermitbox's to give each sandbox one of its own, with the service's processes in its hermitbox-daemon leaf.
Delegate=yes
DelegateSubgroup=hermitbox-daemon
TimeoutStopSec=${MINUTE_MS / SECOND_MS / 2}
NoNewPrivileges=yes
[Install]
WantedBy=default.target
`
}
async function command(args: string[]) {
  const child = Bun.spawn(args, {
    env: {
      ...process.env,
      XDG_RUNTIME_DIR:
        process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`,
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), MINUTE_MS / 2)
  try {
    const [stderr, code] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { ok: code === 0, detail: stderr.trim().slice(-512) }
  } finally {
    clearTimeout(timer)
  }
}
export async function prepareUserUnit(
  paths: LocalPaths,
  probe: HostProbe,
  previousLinger = false,
  onLinger?: () => void,
) {
  if (
    probe.capabilities['user-session']?.state !== 'on' ||
    !Bun.which('systemctl')
  )
    return {
      enabled: false,
      enabledLinger: previousLinger,
      action: `No usable systemd user session, so Hermitbox runs in the background. ${BACKGROUND}`,
    }
  const session = await command([
    'systemctl',
    '--user',
    '--no-ask-password',
    'show-environment',
  ])
  if (!session.ok)
    return {
      enabled: false,
      enabledLinger: previousLinger,
      action: `The systemd user manager did not answer, so Hermitbox runs in the background. ${BACKGROUND}`,
    }
  try {
    const existing = readOwnedText(paths.unit)
    if (existing !== undefined && !existing.startsWith(MARKER))
      return {
        enabled: false,
        enabledLinger: previousLinger,
        action: `Existing unit ${paths.unit} is not managed by Hermitbox, so Hermitbox runs in the background. ${BACKGROUND}`,
      }
  } catch {
    return {
      enabled: false,
      enabledLinger: previousLinger,
      action: `User unit path ${paths.unit} is unavailable, so Hermitbox runs in the background. ${BACKGROUND}`,
    }
  }
  let enabledLinger = previousLinger
  if (probe.capabilities.linger?.state !== 'on') {
    const linger = await command([
      'loginctl',
      '--no-ask-password',
      'enable-linger',
    ])
    if (!linger.ok)
      return {
        enabled: false,
        enabledLinger,
        action:
          'Linger was refused, so Hermitbox runs in the background until you log out. An administrator can run loginctl enable-linger for this user to keep it running after that',
      }
    enabledLinger = true
    onLinger?.()
  }
  // createPrivateFile renames atomically and never follows a destination link.
  mkdirSync(dirname(paths.unit), { recursive: true, mode: 0o700 })
  createPrivateFile(paths.unit, userUnit(paths), true)
  const reload = await command([
    'systemctl',
    '--user',
    '--no-ask-password',
    'daemon-reload',
  ])
  if (!reload.ok)
    return {
      enabled: false,
      enabledLinger,
      action: `The user unit could not be loaded, so Hermitbox runs in the background. ${BACKGROUND}`,
    }
  return {
    enabled: true,
    enabledLinger,
    action: 'systemctl --user status hermitbox',
  }
}
export async function startUserUnit(paths: LocalPaths) {
  const result = await command([
    'systemctl',
    '--user',
    '--no-ask-password',
    'enable',
    '--now',
    paths.unit,
  ])
  if (!result.ok)
    throw new Error(`Could not start the user unit: ${result.detail}`)
}
export async function stopUserUnit(paths: LocalPaths, removeLinger: boolean) {
  const stopped = await command([
    'systemctl',
    '--user',
    '--no-ask-password',
    'disable',
    '--now',
    basename(paths.unit),
  ])
  if (!stopped.ok)
    throw new Error(
      'Could not stop the Hermitbox user unit; inspect systemctl --user status hermitbox',
    )
  if (removeLinger) {
    await disableUserLinger()
  }
}
export async function reloadUserUnits() {
  if (!Bun.which('systemctl')) return
  await command(['systemctl', '--user', '--no-ask-password', 'daemon-reload'])
}
export async function disableUserLinger() {
  const linger = await command([
    'loginctl',
    '--no-ask-password',
    'disable-linger',
  ])
  if (!linger.ok)
    throw new Error(
      'Could not remove the linger Hermitbox enabled; inspect loginctl before purging',
    )
}
