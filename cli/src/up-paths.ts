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
export function ownedPath(
  path: string,
  home: string,
  uid = process.getuid?.(),
) {
  const below = relative(home, resolve(path))
  if (below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below))
    throw new Error(
      `The user preset writes only below ${home}; invalid path ${path}`,
    )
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
    const groupWritable =
      (entry.mode & 0o020) !== 0 &&
      (!privateGroup(entry.gid, uid) || extendedAcl(current))
    if (
      entry.isSymbolicLink() ||
      entry.uid !== uid ||
      entry.mode & 0o002 ||
      groupWritable
    )
      throw new Error(
        `Managed path must be owned and not writable by others: ${current}`,
      )
  }
  return resolve(path)
}
/** Whether `gid` is the user-private group of `uid`: the owner's primary group, with no other
 * member and no other account's primary group, as /etc/passwd and /etc/group say. Group write on such
 * a group (umask 002, the default on Debian and Ubuntu) reaches the owner alone, unless the path has
 * an extended ACL (`extendedAcl`). This is the rule of Debian's OpenSSH and of hermitboxd's
 * runtime/peers.rs. A group the files don't list (from LDAP, say) is not private. */
export function privateGroup(
  gid: number,
  uid: number | undefined,
  files = accountFiles(),
) {
  if (uid === undefined) return false
  const accounts = files.passwd.split('\n').map((line) => line.split(':'))
  const owner = accounts.find((fields) => fields[2] === String(uid))
  if (owner?.[3] !== String(gid)) return false
  if (
    accounts.some(
      (fields) => fields[3] === String(gid) && fields[2] !== String(uid),
    )
  )
    return false
  // Every entry with this number counts: two names can share a GID, and each lends it to its members.
  const groups = files.group
    .split('\n')
    .map((line) => line.split(':'))
    .filter((fields) => fields[2] === String(gid))
  return (
    groups.length > 0 &&
    groups.every((group) =>
      (group[3] ?? '')
        .split(',')
        .every((member) => member === '' || member === owner[0]),
    )
  )
}
let gnuLs: boolean | undefined
/** Whether `path` carries an extended ACL, whose mask the group bits then are: GNU ls prints `+`
 * after the mode of such a path. Any other ls can't tell, so the answer is yes there. */
export function extendedAcl(path: string) {
  const env = { ...process.env, LC_ALL: 'C' }
  gnuLs ??= Bun.spawnSync(['ls', '--version'], {
    stdout: 'pipe',
    stderr: 'ignore',
    env,
  })
    .stdout.toString()
    .includes('GNU coreutils')
  if (!gnuLs) return true
  const listing = Bun.spawnSync(['ls', '-ld', '--', path], {
    stdout: 'pipe',
    stderr: 'ignore',
    env,
  })
  if (listing.exitCode !== 0) return true
  return listing.stdout.toString()[10] === '+'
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
export function userPaths(
  env = process.env,
  home = realpathSync(homedir()),
): LocalPaths {
  const base = (name: string, fallback: string) =>
    env[name] && isAbsolute(env[name] as string)
      ? (env[name] as string)
      : join(home, fallback)
  const runtimeBase = base('XDG_RUNTIME_DIR', '.cache/hermitbox-runtime')
  const inHome = relative(home, runtimeBase)
  const runtime = join(
    inHome === '..' || inHome.startsWith(`..${sep}`) || isAbsolute(inHome)
      ? join(home, '.cache/hermitbox-runtime')
      : runtimeBase,
    'hermitbox',
  )
  const paths = {
    home,
    data: join(base('XDG_DATA_HOME', '.local/share'), 'hermitbox'),
    config: join(base('XDG_CONFIG_HOME', '.config'), 'hermitbox'),
    state: join(base('XDG_STATE_HOME', '.local/state'), 'hermitbox'),
    cache: join(base('XDG_CACHE_HOME', '.cache'), 'hermitbox'),
    runtime,
    cli: join(home, '.local/bin/hermitbox'),
    bootstrap: join(home, '.local/share/hermitbox-cli'),
    unit: join(
      base('XDG_CONFIG_HOME', '.config'),
      'systemd/user/hermitbox.service',
    ),
    client: clientConfigPath(env, home),
    // The lifecycle lock is runtime state, so it lives in the XDG runtime directory.
    operation: join(runtime, 'operation.sqlite'),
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
