// SPDX-License-Identifier: AGPL-3.0-only
/** Launch and stop a managed supervisor, in the foreground or in the background. Readiness needs
 * its owned identity record after gateway binding, so an unrelated listener cannot impersonate a
 * successful startup. */
import { spawn } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HTTP_FRONT_PORT } from '../../control/src/edge-headers.ts'
import { PARENT_DEATH_SIGNAL } from '../../deploy/image-state.ts'
import { processStart } from '../../deploy/supervisor-process.ts'
import { readClientConfig } from './client-config.ts'
import { localRequirements } from './up-local-policy.ts'
import { type LocalInstallation, supervisor } from './up-local-record.ts'

export function localEnvironment(record: LocalInstallation): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HERMITBOX_BUNDLE_DIR: record.bundle,
    HERMITBOX_ASSET_DIR: join(record.bundle, 'control'),
    HERMITBOX_HERMITBOXD_BIN: join(record.bundle, 'bin/hermitboxd'),
    HERMITBOX_AGENTOS_DISTRIBUTION: join(record.bundle, 'agentos'),
    HERMITBOX_LOCAL_PRESET: record.preset,
    HERMITBOX_LOCAL_ENGINE_SOCKET: record.engineSocket,
    DOCKER_HOST: record.engineSocket
      ? `unix://${record.engineSocket}`
      : process.env.DOCKER_HOST,
    HERMITBOX_LOCAL_LAUNCHER: join(record.paths.bootstrap, 'bin/hermitboxd'),
    HERMITBOX_STATE_DIR: record.paths.state,
    HERMITBOX_LOCAL_CONFIG_DIR: record.paths.config,
    HERMITBOX_RUNTIME_DIR: record.paths.runtime,
    HERMITBOX_CLIENT_CONFIG: record.clientConfig,
    HERMITBOX_PUBLIC_URL: record.apiUrl,
    HERMITBOX_RUNTIME: record.runtime,
    HERMITBOX_DEFAULT_ISOLATION:
      typeof record.defaultIsolation === 'string'
        ? record.defaultIsolation
        : (record.defaultIsolation?.join(',') ??
          process.env.HERMITBOX_DEFAULT_ISOLATION),
    HERMITBOX_REQUIRE: localRequirements(record.require).join(','),
    PORT: new URL(record.apiUrl).port || String(HTTP_FRONT_PORT),
    TMPDIR: record.paths.runtime,
    PATH: `${join(record.bundle, 'bin')}:${process.env.PATH ?? ''}`,
  }
}
/** The supervisor's command: util-linux flock --no-fork holds the lock across exec, including
 * the bundled loader, and tini reaps its children. A foreground supervisor also ends with the
 * command that started it (`-p`); a background one outlives it. */
function supervisorCommand(record: LocalInstallation, foreground: boolean) {
  return [
    join(record.bundle, 'bin/flock'),
    '-n',
    '--no-fork',
    join(record.paths.runtime, 'supervisor.lock'),
    join(record.bundle, 'bin/tini'),
    '-s',
    '-g',
    ...(foreground ? ['-p', PARENT_DEATH_SIGNAL] : []),
    '--',
    join(record.bundle, 'bin/hermitbox-image'),
  ]
}
export function launchLocal(record: LocalInstallation) {
  return Bun.spawn(supervisorCommand(record, true), {
    env: localEnvironment(record),
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  })
}
/** Where a background supervisor's output goes: the private configuration directory, emptied at
 * each start so it holds the current run alone. */
export function backgroundLog(record: LocalInstallation) {
  return join(record.paths.config, 'supervisor.log')
}
/** Start the supervisor in a session of its own, so it keeps running when the command that
 * started it, its terminal or its login session ends. Where no systemd user unit supervises it,
 * this is how the user preset keeps running; `hermitbox up` starts it again after a restart. */
export function launchBackground(record: LocalInstallation) {
  const log = openSync(
    backgroundLog(record),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
    0o600,
  )
  try {
    const info = fstatSync(log)
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw new Error(`Unsafe supervisor log: ${backgroundLog(record)}`)
    const [command, ...args] = supervisorCommand(record, false)
    const child = spawn(command as string, args, {
      env: localEnvironment(record),
      detached: true,
      stdio: ['ignore', log, log],
    })
    child.unref()
    return child
  } finally {
    closeSync(log)
  }
}
export async function localReady(
  record: LocalInstallation,
  child?: { exitCode: number | null },
) {
  const deadline = performance.now() + 2 * MINUTE_MS
  while (performance.now() < deadline) {
    if (child && child.exitCode !== null)
      throw new Error(
        `Hermitbox stopped during startup; inspect ${join(record.paths.config, 'startup.log')}`,
      )
    const identity = supervisor(record)
    if (
      identity?.ready &&
      readClientConfig(record.clientConfig) &&
      (
        await fetch(`${record.apiUrl}/healthz`, {
          signal: AbortSignal.timeout(2 * SECOND_MS),
        }).catch(() => undefined)
      )?.ok
    )
      return
    await Bun.sleep(SECOND_MS / 10)
  }
  throw new Error(
    `Hermitbox did not become ready; inspect ${join(record.paths.config, 'startup.log')}`,
  )
}
export async function followLocal(child: Bun.Subprocess) {
  const stop = () => {
    if (child.exitCode === null) child.kill('SIGTERM')
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const code = await child.exited
    if (code)
      throw new Error(
        'The Hermitbox supervisor stopped; inspect its private startup log',
      )
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}
export async function stopLocal(record: LocalInstallation) {
  const identity = supervisor(record)
  if (!identity) return
  process.kill(identity.pid, 'SIGTERM')
  const deadline = performance.now() + MINUTE_MS / 2
  while (performance.now() < deadline) {
    // Linux can clear cmdline while the supervisor is exiting. Only a signal needs its argv.
    if (processStart(identity.pid) !== identity.start) return
    await Bun.sleep(SECOND_MS / 10)
  }
  const current = supervisor(record)
  if (current?.start === identity.start && current.pid === identity.pid)
    process.kill(identity.pid, 'SIGKILL')
}
