// SPDX-License-Identifier: AGPL-3.0-only
/** User-owned CLI credentials make the literal quickstart work after sudo up. Only the public API key is copied; operator, CA and store credentials stay root-only. */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** The verbs `hermitbox config` answers. */
export const CONFIG_VERBS = ['key'] as const
export type ClientConfig = { url: string; key: string }
function parseConfig(value: unknown): ClientConfig {
  if (
    !value ||
    typeof value !== 'object' ||
    !('url' in value) ||
    typeof value.url !== 'string' ||
    !('key' in value) ||
    typeof value.key !== 'string' ||
    !value.key ||
    Object.keys(value).length !== 2
  )
    throw new Error('Invalid CLI credentials')
  const url = new URL(value.url)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error('Invalid CLI API URL')
  return { url: value.url, key: value.key }
}
const CLIENT_FILE = 'hermitbox/client.json'
/** The one place a user's credentials go: HERMITBOX_CONFIG, else an absolute XDG_CONFIG_HOME's
 * hermitbox/client.json, else ~/.config's. Every installer writes here and the CLI reads here. */
export const clientConfigPath = (env = process.env, home = homedir()) =>
  env.HERMITBOX_CONFIG ??
  join(
    env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : join(home, '.config'),
    CLIENT_FILE,
  )
/** Where the CLI looks, in order. sudo usually drops XDG_CONFIG_HOME, so an installer run under it
 * writes ~/.config's file; the CLI reads that one when the XDG file is absent. HERMITBOX_CONFIG names
 * the only file read. */
export function clientConfigCandidates(
  env = process.env,
  home = homedir(),
): string[] {
  if (env.HERMITBOX_CONFIG !== undefined) return [env.HERMITBOX_CONFIG]
  return [
    ...new Set([
      clientConfigPath(env, home),
      join(home, '.config', CLIENT_FILE),
    ]),
  ]
}
export function readClientConfig(
  path?: string,
  env = process.env,
  home = homedir(),
): ClientConfig | undefined {
  for (const candidate of path === undefined
    ? clientConfigCandidates(env, home)
    : [path]) {
    const config = readClientConfigFile(candidate)
    if (config) return config
  }
  return undefined
}
function readClientConfigFile(path: string): ClientConfig | undefined {
  if (!existsSync(path)) return undefined
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new Error('CLI credentials must be an owner-only regular file')
    return parseConfig(JSON.parse(readFileSync(fd, 'utf8')))
  } finally {
    closeSync(fd)
  }
}
export function writeClientConfig(
  config: ClientConfig,
  path = clientConfigPath(),
) {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw new Error('CLI credential directory must belong to its user')
  chmodSync(directory, 0o700)
  const temporary = join(directory, `.client-${crypto.randomUUID()}`)
  const fd = openSync(
    temporary,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  )
  try {
    writeFileSync(fd, `${JSON.stringify(parseConfig(config))}\n`)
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
