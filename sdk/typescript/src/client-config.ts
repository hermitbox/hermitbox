// SPDX-License-Identifier: Apache-2.0
/** Read the public API URL and key the installer saved for this user, so the SDK and the CLI
 * connect the same way after one install. Only reading lives here; the CLI's installer writes the
 * file. Where no Node-compatible runtime is present (a browser), nothing is read. */

/** The URL and key saved in `hermitbox/client.json`. */
export type ClientConfig = { url: string; key: string }

type Env = Record<string, string | undefined>
type Modules = {
  fs: typeof import('node:fs')
  os: typeof import('node:os')
  path: typeof import('node:path')
}
const CLIENT_FILE = 'hermitbox/client.json'

function modules(): Modules | undefined {
  const runtime = (
    globalThis as {
      process?: { getBuiltinModule?: (name: string) => unknown }
    }
  ).process
  if (!runtime?.getBuiltinModule) return undefined
  return {
    fs: runtime.getBuiltinModule('node:fs') as Modules['fs'],
    os: runtime.getBuiltinModule('node:os') as Modules['os'],
    path: runtime.getBuiltinModule('node:path') as Modules['path'],
  }
}
/** Validate a URL and key before they are saved or used. */
export function parseClientConfig(value: unknown): ClientConfig {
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
/** The one place a user's credentials go: HERMITBOX_CONFIG, else an absolute XDG_CONFIG_HOME's
 * hermitbox/client.json, else ~/.config's. Every installer writes here and every client reads
 * here. */
export function clientConfigPath(
  env: Env = processEnv(),
  home = modules()?.os.homedir() ?? '',
) {
  const path = modules()?.path
  if (!path) throw new Error('Saved credentials need a Node-compatible runtime')
  return (
    env.HERMITBOX_CONFIG ??
    path.join(
      env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
        ? env.XDG_CONFIG_HOME
        : path.join(home, '.config'),
      CLIENT_FILE,
    )
  )
}
/** Where a client looks, in order. sudo usually drops XDG_CONFIG_HOME, so an installer run under
 * it writes ~/.config's file; a client reads that one when the XDG file is absent.
 * HERMITBOX_CONFIG names the only file read. */
export function clientConfigCandidates(
  env: Env = processEnv(),
  home = modules()?.os.homedir() ?? '',
): string[] {
  const path = modules()?.path
  if (!path) return []
  if (env.HERMITBOX_CONFIG !== undefined) return [env.HERMITBOX_CONFIG]
  return [
    ...new Set([
      clientConfigPath(env, home),
      path.join(home, '.config', CLIENT_FILE),
    ]),
  ]
}
/** The saved credentials, or undefined when none are saved. A file that is not the user's own,
 * owner-only regular file is refused, never read. */
export function readClientConfig(
  path?: string,
  env: Env = processEnv(),
  home = modules()?.os.homedir() ?? '',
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
  const node = modules()
  if (!node) return undefined
  const { fs } = node
  if (!fs.existsSync(path)) return undefined
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    const uid = (
      globalThis as { process?: { getuid?: () => number } }
    ).process?.getuid?.()
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
      throw new Error('CLI credentials must be an owner-only regular file')
    return parseClientConfig(JSON.parse(fs.readFileSync(fd, 'utf8')))
  } finally {
    fs.closeSync(fd)
  }
}
function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {}
}
/** The URL and key a client uses: what it was given, then HERMITBOX_API_URL and HERMITBOX_API_KEY,
 * then the saved file. A saved key is used only for the saved URL, so a key never goes to an
 * address it wasn't issued for. */
export function resolveCredentials(
  given: { url?: string; key?: string },
  env: Env = processEnv(),
) {
  const url = given.url ?? env.HERMITBOX_API_URL
  const key = given.key ?? env.HERMITBOX_API_KEY
  if (key) return { url, key }
  const saved = readClientConfig(undefined, env)
  const savedUrl = url ?? saved?.url
  return {
    url: savedUrl,
    key: saved && saved.url === savedUrl ? saved.key : undefined,
  }
}
