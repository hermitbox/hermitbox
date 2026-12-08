// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `hermitbox deploy cloudflare`: stages the standalone Cloudflare Worker
 * template, ensures Cloudflare authentication (via `CLOUDFLARE_API_TOKEN` or
 * interactive `wrangler login`) and the optional R2 snapshots bucket, uploads
 * generated `HERMITBOX_API_KEY` / `HERMITBOX_TOKEN_SECRET` via `wrangler deploy
 * --secrets-file`, waits for `/healthz`, and stores client credentials in
 * `~/.config/hermitbox/client.json`.
 *
 * Does not manage Linux systemd hosts (`up-server.ts`) or `hermitbox-db`
 * databases (`db-cloud.ts`).
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import { CLOUDFLARE_MANAGED_IMAGE } from '../../integrations/cloudflare/src/capabilities.ts'
import {
  clientConfigPath,
  writeClientConfig,
  writePrivateFile,
} from './client-config.ts'
import { packCloudflareTemplate } from './deploy-cloudflare-pack.ts' with {
  type: 'macro',
}
import type { CloudflareTemplateFile } from './deploy-cloudflare-pack.ts'
import { flags } from './sandbox.ts'
import { userPaths } from './up-paths.ts'

export const DEPLOY_VERBS = ['cloudflare'] as const
export const DEPLOY_FLAGS = [
  '--name',
  '--domain',
  '--dockerfile',
  '--dir',
  '--check',
  '--no-save-config',
] as const

const VALUE_FLAGS = new Set(['--name', '--domain', '--dockerfile', '--dir'])
const BOOLEAN_FLAGS = new Set(['--check', '--no-save-config'])
const DEFAULT_WORKER_NAME = 'hermitbox'
const WORKER_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const WRANGLER_SPEC = 'wrangler@4.169.0'
const SECRET_BYTES = 32
const READY_WAIT_MS = 60 * SECOND_MS
const READY_POLL_MS = SECOND_MS
/**
 * Right after a deploy, workers.dev answers some requests with Cloudflare's
 * plain-text `error code: 1042` while the new route reaches every edge, mixed
 * with the Worker's own answers for a few seconds. Ready means this many
 * answers in a row, a poll apart, all from the Worker.
 */
export const READY_IN_A_ROW = 8
const USAGE =
  'Usage: hermitbox deploy cloudflare [--name <worker-name>] [--domain <hostname>] [--dockerfile <path>] [--dir <path>] [--check] [--no-save-config]'

const CLOUDFLARE_TEMPLATE: CloudflareTemplateFile[] = packCloudflareTemplate()
const flag = flags(DEPLOY_FLAGS)

type StoredSecrets = {
  HERMITBOX_API_KEY: string
  HERMITBOX_TOKEN_SECRET: string
}

export type CommandResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type DeployDeps = {
  env?: NodeJS.ProcessEnv
  template?: CloudflareTemplateFile[]
  run?: (
    command: string[],
    options: {
      cwd: string
      env: Record<string, string | undefined>
      interactive?: boolean
    },
  ) => Promise<CommandResult>
  hasCommand?: (name: string) => boolean
  fetcher?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  onProgress?: (line: string) => void
}

function defaultHasCommand(name: string): boolean {
  return Boolean(Bun.which(name))
}

async function defaultRun(
  command: string[],
  options: {
    cwd: string
    env: Record<string, string | undefined>
    interactive?: boolean
  },
): Promise<CommandResult> {
  const proc = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.interactive ? 'inherit' : 'ignore',
    stdout: options.interactive ? 'inherit' : 'pipe',
    stderr: options.interactive ? 'inherit' : 'pipe',
  })
  if (options.interactive) {
    const exitCode = await proc.exited
    return { exitCode, stdout: '', stderr: '' }
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

function validateArgs(args: string[]) {
  if (args[0] !== 'cloudflare') {
    throw new Error(USAGE)
  }
  const rest = args.slice(1)
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? ''
    if (VALUE_FLAGS.has(token)) {
      const value = rest[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error(`${token} needs a value`)
      }
      i += 1
      continue
    }
    if (BOOLEAN_FLAGS.has(token)) continue
    throw new Error(USAGE)
  }
}

export function validateWorkerName(raw: string | undefined): string {
  const name = raw?.trim() || DEFAULT_WORKER_NAME
  if (!WORKER_NAME_RE.test(name)) {
    throw new Error(
      `Invalid Cloudflare Worker name "${name}": use 1-63 lowercase letters, digits, or hyphens`,
    )
  }
  return name
}

export function validateEdgeDomain(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined
  const domain = raw.trim().toLowerCase()
  if (
    domain.includes('://') ||
    domain.includes('/') ||
    domain.includes(':') ||
    !HOSTNAME_RE.test(domain)
  ) {
    throw new Error(`--domain must be a bare DNS hostname, got "${raw}"`)
  }
  return domain
}

function readRegularFileNoFollow(path: string, label: string): string {
  const resolved = resolve(path)
  if (!existsSync(resolved)) {
    throw new Error(`${label} not found: ${resolved}`)
  }
  const stat = lstatSync(resolved)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} must be a regular file: ${resolved}`)
  }
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function ensureRealDir(dir: string) {
  mkdirSync(dir, { recursive: true })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Target path must be a directory: ${dir}`)
  }
}

function writeStagedFile(dir: string, relPath: string, content: string) {
  const target = join(dir, relPath)
  ensureRealDir(dirname(target))
  if (existsSync(target)) {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${target}`)
    }
  }
  const temporary = join(dirname(target), `.staged-${crypto.randomUUID()}`)
  const fd = openSync(
    temporary,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o644,
  )
  try {
    writeFileSync(fd, content)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, target)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
}

type WranglerConfigShape = {
  name: string
  r2_buckets?: Array<{ binding: string; bucket_name: string }>
  routes?: Array<{ pattern: string; custom_domain?: boolean }>
  containers?: Array<{
    name: string
    class_name: string
    scheduling_policy?: string
    images?: Record<string, { dockerfile?: string; image?: string }>
  }>
  vars?: Record<string, string>
  [key: string]: unknown
}

/**
 * The commands, run in the staging directory, that take a deploy off
 * Cloudflare. Deleting the Worker leaves its Container application running
 * and billing, so it is deleted by its id as well.
 */
export function removalCommands(
  rawTemplate: string,
  workerName: string,
  snapshots: boolean,
): string[] {
  const parsed = JSON.parse(rawTemplate) as WranglerConfigShape
  const application = parsed.containers?.[0]?.name
  return [
    'npx wrangler delete',
    ...(application
      ? [
          'npx wrangler containers list',
          `npx wrangler containers delete <id of ${application}>`,
        ]
      : []),
    ...(snapshots
      ? [`npx wrangler r2 bucket delete ${workerName}-snapshots`]
      : []),
  ]
}

export function renderWranglerConfig(
  rawTemplate: string,
  options: {
    workerName: string
    domain?: string
    customDockerfile?: boolean
    includeR2: boolean
  },
): string {
  const parsed = JSON.parse(rawTemplate) as WranglerConfigShape
  parsed.name = options.workerName
  if (options.includeR2) {
    parsed.r2_buckets = [
      { binding: 'SNAPSHOTS', bucket_name: `${options.workerName}-snapshots` },
    ]
  } else {
    delete parsed.r2_buckets
  }
  const vars: Record<string, string> = { ...(parsed.vars ?? {}) }
  if (options.domain) {
    parsed.routes = [{ pattern: options.domain, custom_domain: true }]
    vars.HERMITBOX_EDGE_DOMAIN = options.domain
    vars.HERMITBOX_PUBLIC_ORIGIN = `https://${options.domain}`
  } else {
    delete parsed.routes
    delete vars.HERMITBOX_EDGE_DOMAIN
    delete vars.HERMITBOX_PUBLIC_ORIGIN
  }
  if (options.customDockerfile) {
    const containers = parsed.containers ?? []
    if (containers[0]) {
      containers[0] = {
        ...containers[0],
        images: { default: { dockerfile: './Dockerfile' } },
      }
      parsed.containers = containers
    }
    delete vars.HERMITBOX_CONTAINER_IMAGES
  }
  parsed.vars = vars
  return `${JSON.stringify(parsed, null, 2)}\n`
}

function deployHome(env: NodeJS.ProcessEnv): string {
  const raw = env.HOME?.trim()
  if (raw) {
    if (!existsSync(raw)) return resolve(raw)
    const stat = lstatSync(raw)
    if (stat.isSymbolicLink() && !stat.isDirectory()) {
      return resolve(raw)
    }
    return realpathSync(raw)
  }
  return realpathSync(homedir())
}

function isInsideDir(parentDir: string, candidate: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertNoContextOverlap(
  dirPath: string,
  secretsDirPath: string,
  configDirPath: string,
) {
  if (
    isInsideDir(dirPath, secretsDirPath) ||
    isInsideDir(secretsDirPath, dirPath) ||
    isInsideDir(dirPath, configDirPath) ||
    isInsideDir(configDirPath, dirPath)
  ) {
    throw new Error(
      `Refusing --dir ${dirPath} because it overlaps Hermitbox credentials (${secretsDirPath} or ${configDirPath}); choose an isolated directory`,
    )
  }
}

function ensurePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Secrets directory must be a regular directory: ${dir}`)
  }
  chmodSync(dir, 0o700)
}

function readSecretsNoFollow(path: string): StoredSecrets | undefined {
  if (!existsSync(path)) {
    try {
      lstatSync(path)
      throw new Error(`Secrets file must be a regular file: ${path}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Secrets file must be a regular file: ${path}`)
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const parsed = JSON.parse(
      readFileSync(fd, 'utf8'),
    ) as Partial<StoredSecrets>
    if (parsed.HERMITBOX_API_KEY && parsed.HERMITBOX_TOKEN_SECRET) {
      chmodSync(path, 0o600)
      return {
        HERMITBOX_API_KEY: parsed.HERMITBOX_API_KEY,
        HERMITBOX_TOKEN_SECRET: parsed.HERMITBOX_TOKEN_SECRET,
      }
    }
  } finally {
    closeSync(fd)
  }
  return undefined
}

export function persistedSecretsPath(
  secretsDir: string,
  dir: string,
  workerName: string,
): string {
  const dirDigest = createHash('sha256')
    .update(resolve(dir))
    .digest('hex')
    .slice(0, 16)
  return join(secretsDir, `${workerName}-${dirDigest}.secrets.json`)
}

function readOrCreateSecrets(
  dir: string,
  secretsDir: string,
  workerName: string,
): StoredSecrets {
  ensurePrivateDir(secretsDir)
  const targetPath = persistedSecretsPath(secretsDir, dir, workerName)
  const legacyPath = join(dir, '.hermitbox-secrets.json')
  let hasLegacy = false
  try {
    lstatSync(legacyPath)
    hasLegacy = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (hasLegacy) {
    let legacy: StoredSecrets | undefined
    try {
      legacy = readSecretsNoFollow(legacyPath)
    } catch (error) {
      throw new Error(
        `Legacy secrets file inside build context must be fixed or removed (${legacyPath}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (!legacy) {
      throw new Error(
        `Legacy secrets file inside build context is incomplete; inspect and remove ${legacyPath} before deploying`,
      )
    }
    if (!existsSync(targetPath)) {
      writePrivateFile(
        targetPath,
        `${JSON.stringify(legacy, null, 2)}\n`,
        'Cloudflare Worker secrets',
      )
    }
    unlinkSync(legacyPath)
  }

  const existing = readSecretsNoFollow(targetPath)
  if (existing) return existing

  const generated: StoredSecrets = {
    HERMITBOX_API_KEY: randomBytes(SECRET_BYTES).toString('base64url'),
    HERMITBOX_TOKEN_SECRET: randomBytes(SECRET_BYTES).toString('base64url'),
  }
  writePrivateFile(
    targetPath,
    `${JSON.stringify(generated, null, 2)}\n`,
    'Cloudflare Worker secrets',
  )
  return generated
}

export function resolveWranglerCommand(
  dir: string,
  env: NodeJS.ProcessEnv,
  hasCommand: (name: string) => boolean,
): string[] {
  const override = env.CLOUDFLARE_WRANGLER_BIN?.trim()
  if (override) return [override]
  const local = join(dir, 'node_modules', '.bin', 'wrangler')
  if (existsSync(local)) return [local]
  if (hasCommand('wrangler')) return ['wrangler']
  if (hasCommand('bunx')) return ['bunx', WRANGLER_SPEC]
  if (hasCommand('npx')) return ['npx', '-y', WRANGLER_SPEC]
  throw new Error(
    'wrangler, bunx, or npx is required to deploy Hermitbox to Cloudflare',
  )
}

export function extractWorkersDevUrl(
  output: string,
  workerName: string,
): string | undefined {
  const matches =
    output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\b/gi) ?? []
  const exactPrefix = `https://${workerName.toLowerCase()}.`
  return (
    matches.find((candidate) =>
      candidate.toLowerCase().startsWith(exactPrefix),
    ) ?? matches[0]
  )
}

export async function waitForHealthz(
  url: string,
  deps: {
    fetcher: typeof fetch
    sleep: (ms: number) => Promise<void>
    now: () => number
    onProgress: (line: string) => void
  },
) {
  const deadline = deps.now() + READY_WAIT_MS
  let okInARow = 0
  let lastStatus = 'no answer'
  while (deps.now() < deadline) {
    try {
      const response = await deps.fetcher(`${url}/healthz`)
      if (response.status === StatusCodes.OK) {
        const body = (await response.json().catch(() => undefined)) as
          | { status?: string }
          | undefined
        if (body?.status === 'ok') {
          okInARow += 1
          if (okInARow >= READY_IN_A_ROW) return
        } else {
          okInARow = 0
          lastStatus = 'unexpected payload'
        }
      } else {
        okInARow = 0
        const text = (await response.text().catch(() => '')).trim()
        lastStatus = text.startsWith('error code:')
          ? `${response.status} ${text}, Cloudflare is still publishing the route`
          : String(response.status)
      }
    } catch {
      okInARow = 0
      lastStatus = 'no answer'
    }
    deps.onProgress(`Waiting for ${url}/healthz (${lastStatus})`)
    await deps.sleep(READY_POLL_MS)
  }
  throw new Error(
    `${url}/healthz did not report status ok within ${READY_WAIT_MS / SECOND_MS} seconds (last: ${lastStatus})`,
  )
}

const INSTALL_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'BUN_INSTALL',
  'BUN_INSTALL_CACHE_DIR',
  'npm_config_cache',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'SYSTEMROOT',
  'COMSPEC',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
] as const

export function buildInstallEnv(
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = {}
  for (const key of INSTALL_ENV_KEYS) {
    const value = env[key]
    if (value !== undefined) {
      sanitized[key] = value
    }
  }
  return sanitized
}

function buildWranglerEnv(
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  return {
    ...env,
    WRANGLER_SEND_METRICS: 'false',
  }
}

export async function deploy(args: string[], deps: DeployDeps = {}) {
  const env = deps.env ?? process.env
  validateArgs(args)
  const workerName = validateWorkerName(flag.value(args, '--name'))
  const domain = validateEdgeDomain(flag.value(args, '--domain'))
  const dockerfileRaw = flag.value(args, '--dockerfile')
  const customDockerfile = dockerfileRaw
    ? readRegularFileNoFollow(dockerfileRaw, 'Dockerfile')
    : undefined
  const paths = userPaths(env, deployHome(env))
  const dir = resolve(
    flag.value(args, '--dir') ??
      join(paths.data, 'deploy', 'cloudflare', workerName),
  )
  const secretsDir = join(paths.state, 'deploy', 'cloudflare')
  assertNoContextOverlap(dir, secretsDir, paths.config)
  const noSaveConfig = flag.has(args, '--no-save-config')
  const hasCommand = deps.hasCommand ?? defaultHasCommand

  if (flag.has(args, '--check')) {
    return {
      target: 'cloudflare',
      workerName,
      dir,
      image: dockerfileRaw ? resolve(dockerfileRaw) : CLOUDFLARE_MANAGED_IMAGE,
      ...(domain
        ? { edgeDomain: domain, publicOrigin: `https://${domain}` }
        : {}),
      saveConfig: !noSaveConfig,
      actions: [
        { item: 'stage Cloudflare Worker template', needed: true },
        {
          item: 'install Cloudflare packages',
          needed:
            !existsSync(
              join(dir, 'node_modules', '@cloudflare', 'containers'),
            ) || !existsSync(join(dir, 'node_modules', '.bin', 'wrangler')),
        },
        {
          item: 'sign in to Cloudflare',
          needed: !env.CLOUDFLARE_API_TOKEN?.trim(),
        },
        {
          item: `create R2 bucket ${workerName}-snapshots`,
          needed: true,
        },
        { item: 'deploy Worker, Durable Objects and Containers', needed: true },
      ],
      changes: false,
    }
  }

  const template = deps.template ?? CLOUDFLARE_TEMPLATE
  const wranglerTemplate = template.find(
    (file) => file.path === 'wrangler.jsonc',
  )?.text
  if (!wranglerTemplate) {
    throw new Error('Bundled Cloudflare template lacks wrangler.jsonc')
  }

  ensureRealDir(dir)
  ensurePrivateDir(secretsDir)
  assertNoContextOverlap(
    realpathSync(dir),
    realpathSync(secretsDir),
    existsSync(paths.config) ? realpathSync(paths.config) : paths.config,
  )
  for (const file of template) {
    if (file.path === 'wrangler.jsonc') continue
    const content =
      file.path === 'Dockerfile' && customDockerfile !== undefined
        ? customDockerfile
        : file.text
    writeStagedFile(dir, file.path, content)
  }
  const ignoredPatterns = [
    'node_modules/',
    '.wrangler/',
    '.hermitbox-secrets.json',
    '.deploy-secrets-*',
  ]
  writeStagedFile(dir, '.gitignore', `${ignoredPatterns.join('\n')}\n`)
  writeStagedFile(
    dir,
    '.dockerignore',
    `${['.git/', ...ignoredPatterns].join('\n')}\n`,
  )
  writeStagedFile(
    dir,
    'wrangler.jsonc',
    renderWranglerConfig(wranglerTemplate, {
      workerName,
      domain,
      customDockerfile: Boolean(customDockerfile),
      includeR2: true,
    }),
  )

  const run = deps.run ?? defaultRun
  const wranglerEnv = buildWranglerEnv(env)
  const onProgress =
    deps.onProgress ?? ((line: string) => console.error(`  ${line}`))

  if (
    !existsSync(join(dir, 'node_modules', '@cloudflare', 'containers')) ||
    !existsSync(join(dir, 'node_modules', '.bin', 'wrangler'))
  ) {
    const installCmd = hasCommand('bun')
      ? ['bun', 'install', '--frozen-lockfile', '--ignore-scripts']
      : hasCommand('npm')
        ? ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']
        : undefined
    if (!installCmd) {
      throw new Error(
        'bun or npm is required to install @cloudflare/containers in the deployment directory',
      )
    }
    onProgress(`Installing Cloudflare packages in ${dir}`)
    const installed = await run(installCmd, {
      cwd: dir,
      env: buildInstallEnv(env),
    })
    if (installed.exitCode !== 0) {
      throw new Error(
        `Package installation failed (${installed.exitCode}): ${installed.stderr.trim() || installed.stdout.trim()}`,
      )
    }
  }

  const wrangler = resolveWranglerCommand(dir, env, hasCommand)

  if (!env.CLOUDFLARE_API_TOKEN?.trim()) {
    const whoami = await run([...wrangler, 'whoami'], {
      cwd: dir,
      env: wranglerEnv,
    })
    const loggedIn =
      whoami.exitCode === 0 &&
      !/not authenticated/i.test(`${whoami.stdout}\n${whoami.stderr}`)
    if (!loggedIn) {
      onProgress('Opening Cloudflare sign-in')
      const logged = await run([...wrangler, 'login'], {
        cwd: dir,
        env: wranglerEnv,
        interactive: true,
      })
      if (logged.exitCode !== 0) {
        throw new Error('Cloudflare sign-in did not complete')
      }
    }
  }

  const bucketName = `${workerName}-snapshots`
  let snapshots = true
  let snapshotsNote: string | undefined
  const bucketRes = await run(
    [...wrangler, 'r2', 'bucket', 'create', bucketName],
    { cwd: dir, env: wranglerEnv },
  )
  if (bucketRes.exitCode !== 0) {
    const combined = `${bucketRes.stdout}\n${bucketRes.stderr}`
    if (/already exists|10004/i.test(combined)) {
      snapshots = true
    } else if (/enable r2|10042/i.test(combined)) {
      snapshots = false
      snapshotsNote =
        'R2 is not enabled on this Cloudflare account; enable R2 in the Cloudflare dashboard and re-run to enable directory snapshots and sleep that keeps /data'
      writeStagedFile(
        dir,
        'wrangler.jsonc',
        renderWranglerConfig(wranglerTemplate, {
          workerName,
          domain,
          customDockerfile: Boolean(customDockerfile),
          includeR2: false,
        }),
      )
    } else {
      throw new Error(
        `Failed to create R2 bucket ${bucketName}: ${combined.trim() || `exit ${bucketRes.exitCode}`}`,
      )
    }
  }

  const secrets = readOrCreateSecrets(dir, secretsDir, workerName)
  const tempSecretsPath = join(
    secretsDir,
    `.deploy-secrets-${crypto.randomUUID()}.json`,
  )
  let deployResult: CommandResult
  try {
    writePrivateFile(
      tempSecretsPath,
      `${JSON.stringify(secrets)}\n`,
      'Temporary Cloudflare secrets',
    )
    onProgress(`Deploying ${workerName} to Cloudflare`)
    deployResult = await run(
      [...wrangler, 'deploy', '--secrets-file', tempSecretsPath],
      { cwd: dir, env: wranglerEnv },
    )
  } finally {
    if (existsSync(tempSecretsPath)) unlinkSync(tempSecretsPath)
  }

  if (deployResult.exitCode !== 0) {
    const combined = `${deployResult.stdout}\n${deployResult.stderr}`.trim()
    throw new Error(
      `Cloudflare deploy failed (${deployResult.exitCode})${combined ? `: ${combined}` : ''}`,
    )
  }

  const url = domain
    ? `https://${domain}`
    : extractWorkersDevUrl(
        `${deployResult.stdout}\n${deployResult.stderr}`,
        workerName,
      )
  if (!url) {
    throw new Error(
      'Deployed the Worker, but could not determine its HTTPS URL from Wrangler output; set HERMITBOX_API_URL manually',
    )
  }

  await waitForHealthz(url, {
    fetcher: deps.fetcher ?? fetch,
    sleep: deps.sleep ?? ((ms) => Bun.sleep(ms)),
    now: deps.now ?? Date.now,
    onProgress,
  })

  if (!noSaveConfig) {
    writeClientConfig(
      { url, key: secrets.HERMITBOX_API_KEY },
      clientConfigPath(env),
    )
  }

  return {
    target: 'cloudflare',
    workerName,
    url,
    dir,
    image: customDockerfile ? 'custom-dockerfile' : CLOUDFLARE_MANAGED_IMAGE,
    snapshots,
    ...(snapshotsNote ? { snapshotsNote } : {}),
    ...(domain ? { edgeDomain: domain } : {}),
    remove: removalCommands(wranglerTemplate, workerName, snapshots),
    savedConfig: !noSaveConfig,
    ...(noSaveConfig ? {} : { configPath: clientConfigPath(env) }),
  }
}
