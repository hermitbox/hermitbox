// SPDX-License-Identifier: AGPL-3.0-only
/** Owned installation paths and no-follow preflight. The user preset never writes beyond
 * its home, including when XDG variables or existing links point elsewhere. */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { clientConfigPath } from './client-config.ts'

export type LocalPaths = {
  home: string
  data: string
  config: string
  state: string
  cache: string
  runtime: string
  cli: string
  bootstrap: string
  unit: string
  client: string
  operation: string
}
export function ownedPath(path: string, home: string, uid = process.getuid?.()) {
  const below = relative(home, resolve(path))
  if (below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below))
    throw new Error(`The user preset writes only below ${home}; invalid path ${path}`)
  let current = home
  for (const part of ['', ...below.split(sep).filter(Boolean)]) {
    current = join(current, part)
    if (!existsSync(current)) {
      // lstat also detects a dangling link, which existsSync intentionally follows.
      try {
        lstatSync(current)
        throw new Error(`Managed path must not be a link: ${current}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    const entry = lstatSync(current)
    const groupWritable = (entry.mode & 0o020) !== 0 && !privateGroup(entry.gid, uid)
    if (entry.isSymbolicLink() || entry.uid !== uid || entry.mode & 0o002 || groupWritable)
      throw new Error(`Managed path must be owned and not writable by others: ${current}`)
  }
  return resolve(path)
}
/** Whether `gid` is the user-private group of `uid`: the owner's primary group, with no other
 * member and no other account's primary group, as /etc/passwd and /etc/group say. Group write on such
 * a group (umask 002, the default on Debian and Ubuntu) reaches the owner alone. This is the rule of
 * Debian's OpenSSH for the same check. A group the files don't list (from LDAP, say) is not private. */
export function privateGroup(gid: number, uid: number | undefined, files = accountFiles()) {
  if (uid === undefined) return false
  const accounts = files.passwd.split('\n').map((line) => line.split(':'))
  const owner = accounts.find((fields) => fields[2] === String(uid))
  if (owner?.[3] !== String(gid)) return false
  if (accounts.some((fields) => fields[3] === String(gid) && fields[2] !== String(uid))) return false
  const group = files.group
    .split('\n')
    .map((line) => line.split(':'))
    .find((fields) => fields[2] === String(gid))
  if (group === undefined) return false
  return (group[3] ?? '').split(',').every((member) => member === '' || member === owner[0])
}
function accountFiles() {
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }
  return { passwd: read('/etc/passwd'), group: read('/etc/group') }
}
export function userPaths(env = process.env, home = realpathSync(homedir())): LocalPaths {
  const base = (name: string, fallback: string) =>
    env[name] && isAbsolute(env[name] as string) ? (env[name] as string) : join(home, fallback)
  const runtime = base('XDG_RUNTIME_DIR', '.cache/hermitbox-runtime')
  const inHome = relative(home, runtime)
  const paths = {
    home,
    data: join(base('XDG_DATA_HOME', '.local/share'), 'hermitbox'),
    config: join(base('XDG_CONFIG_HOME', '.config'), 'hermitbox'),
    state: join(base('XDG_STATE_HOME', '.local/state'), 'hermitbox'),
    cache: join(base('XDG_CACHE_HOME', '.cache'), 'hermitbox'),
    runtime: join(
      inHome === '..' || inHome.startsWith(`..${sep}`) || isAbsolute(inHome)
        ? join(home, '.cache/hermitbox-runtime')
        : runtime,
      'hermitbox',
    ),
    cli: join(home, '.local/bin/hermitbox'),
    bootstrap: join(home, '.local/share/hermitbox-cli'),
    unit: join(base('XDG_CONFIG_HOME', '.config'), 'systemd/user/hermitbox.service'),
    client: clientConfigPath(env, home),
    operation: join(home, '.hermitbox-operation.sqlite'),
  }
  for (const path of Object.values(paths)) ownedPath(path, home)
  return paths
}
export function containerPaths(): LocalPaths {
  const paths = {
    home: '/opt/hermitbox',
    data: '/opt/hermitbox/local',
    config: '/etc/hermitbox-local',
    state: '/var/lib/hermitbox',
    cache: '/opt/hermitbox/cache',
    runtime: '/run/hermitbox-local',
    cli: '/usr/local/bin/hermitbox',
    bootstrap: '/opt/hermitbox/cli',
    unit: '/etc/hermitbox-local/no-user-unit',
    client: clientConfigPath(),
    operation: '/opt/hermitbox/operation.sqlite',
  }
  for (const path of Object.values(paths)) ownedPath(path, '/', 0)
  return paths
}
