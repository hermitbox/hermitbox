// SPDX-License-Identifier: AGPL-3.0-only
/** User-owned CLI credentials make the literal quickstart work after sudo up. Only the public API key is copied; operator, CA and store credentials stay root-only. The SDK owns reading them. */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type ClientConfig,
  clientConfigPath,
  parseClientConfig,
} from 'hermitbox'

/** The verbs `hermitbox config` answers. */
export const CONFIG_VERBS = ['key'] as const
export type { ClientConfig } from 'hermitbox'
export { clientConfigPath, readClientConfig } from 'hermitbox'
export function writeClientConfig(
  config: ClientConfig,
  path = clientConfigPath(),
) {
  return writePrivateFile(
    path,
    `${JSON.stringify(parseClientConfig(config))}\n`,
    'CLI credential',
  )
}
/**
 * Writes a secret file only its user can read: in a 0700 directory the user owns, through a
 * uniquely named temporary file opened exclusively and without following a link (mode 0600),
 * renamed into place, so a link planted at either name is never written through. `what` names
 * the file in the refusal when the directory is not the user's.
 */
export function writePrivateFile(path: string, contents: string, what: string) {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw new Error(`${what} directory must belong to its user`)
  chmodSync(directory, 0o700)
  const temporary = join(directory, `.private-${crypto.randomUUID()}`)
  const fd = openSync(
    temporary,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  )
  try {
    writeFileSync(fd, contents)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, path)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
  return path
}
/** An installer's last step: drop to the invoking user and save the public API URL and key where
 * that user's CLI reads them. */
export function installClientConfig(config: ClientConfig, env = process.env) {
  return writeClientConfig(
    config,
    clientConfigPath(env, callerHomeAndDropPrivileges()),
  )
}
export function callerHomeAndDropPrivileges(): string {
  if (
    process.getuid?.() !== 0 ||
    !process.env.SUDO_UID ||
    process.env.SUDO_UID === '0'
  )
    return homedir()
  if (!/^\d+$/.test(process.env.SUDO_UID))
    throw new Error('Invalid sudo caller')
  const record = Bun.spawnSync(['getent', 'passwd', process.env.SUDO_UID])
  const fields = record.stdout.toString().trim().split(':')
  const uid = Number(fields[2]),
    gid = Number(fields[3]),
    home = fields[5]
  if (
    record.exitCode !== 0 ||
    uid !== Number(process.env.SUDO_UID) ||
    !Number.isSafeInteger(gid) ||
    !home?.startsWith('/') ||
    !lstatSync(home).isDirectory()
  )
    throw new Error('Cannot resolve the sudo caller home')
  if (!process.setgroups || !process.setgid || !process.setuid)
    throw new Error('Cannot drop installer privileges on this runtime')
  process.setgroups([])
  process.setgid(gid)
  process.setuid(uid)
  if (process.getuid?.() !== uid || process.getgid?.() !== gid)
    throw new Error('Installer privilege drop failed')
  return home
}
