// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Idempotent Linux/systemd one-box installation. Check mode reads prerequisites and prints no credentials. */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  HOST_MACHINE,
  RELEASE_MACHINES,
} from '../../control/src/bundle-release.ts'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  BOOTSTRAP_SIGNATURE_ASSET,
  BOOTSTRAP_SIGNATURE_SUFFIX,
} from '../../control/src/join-bootstrap.ts'
import { API_TLS_UNIT } from '../../control/src/managed-api.ts'
import type { OperatorToken } from '../../control/src/operator-api.ts'
import { NAMESPACE_HELPER_ASSET } from '../../control/src/server-release.ts'
import { ensureBucket } from '../../control/src/store-bootstrap.ts'
import { capabilitySummary, hostProbe } from '../../deploy/host-probe.ts'
import { DEFAULT_AGENTOS } from '../../deploy/local-layout.ts'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import { installClientConfig } from './client-config.ts'
import { streamProgress } from './progress.ts'
import { flags } from './sandbox.ts'
import {
  API_TLS_WAIT_MS,
  apiTlsReady,
  configureApiTls,
  edgeTlsFront,
} from './up-acme.ts'
import { managedApiTls, pebbleOptions, serverDomain } from './up-acme-config.ts'
import { installAgentos } from './up-agentos.ts'
import {
  FLEET_HANDOUT_DIR,
  FLEET_HERMITBOXD_BIN,
  installBinary,
  installVmDescriptor,
  withServerRelease,
} from './up-assets.ts'
import { configurations } from './up-config.ts'
import { readEnvironment, writeChanged } from './up-files.ts'
import { checkHostRuntime, configureHostRuntime } from './up-host.ts'
import { imageChoice, upImage } from './up-image.ts'
import {
  defaultAllowedImages,
  ensureAgentPublicOrigin,
  recordDefaultImages,
  refreshDefaultImages,
  serverAgentPublicOrigin,
} from './up-images.ts'
import {
  installNamespaceHelper,
  namespaceProfileUndo,
  reconcileNamespaceProfile,
} from './up-namespaces.ts'
import { UP_FLAGS } from './up-preset.ts'
import { localStorageImage } from './up-storage-image.ts'
import { announce, printSummary } from './up-summary.ts'
import { container, nodeUnits, service } from './up-units.ts'

const flag = flags(UP_FLAGS)

export const runInstallCommand = async (
  args: string[],
  quiet = true,
  redactions: string[] = [],
  /** What the command reads on standard input: a secret that must stay out of its arguments. */
  input?: string,
) => {
  const p = Bun.spawn(args, {
    ...(input === undefined ? {} : { stdin: new Blob([input]) }),
    stdout: quiet ? 'pipe' : 'inherit',
    stderr: 'pipe',
    env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
  })
  const [stdout, stderr] = await Promise.all([
    quiet ? new Response(p.stdout).text() : Promise.resolve(''),
    new Response(p.stderr).text(),
  ])
  if ((await p.exited) !== 0) {
    let detail = `${stdout}\n${stderr}`
    for (const secret of redactions)
      detail = detail.replaceAll(secret, '[redacted]')
    throw new Error(`${args[0]} failed: ${detail.slice(-8192)}`)
  }
}
const active = (unit: string) =>
  Bun.spawnSync(['systemctl', 'is-active', '--quiet', unit]).exitCode === 0
export function upPlan(domain: string) {
  return {
    architecture: process.arch,
    version: HERMITBOX_VERSION,
    domain,
    linux: process.platform === 'linux',
    systemd: existsSync('/run/systemd/system'),
    root: process.getuid?.() === 0,
    actions: [
      { item: 'Docker', needed: !Bun.which('docker') },
      { item: 'nftables', needed: !Bun.which('nft') },
      {
        item: 'release binaries and assets',
        needed: !existsSync('/opt/hermitbox/hermitbox-control'),
      },
      {
        item: 'root-only unit environments',
        needed: !existsSync('/etc/hermitbox/control.env'),
      },
      {
        item: 'Postgres and S3 volumes and units',
        needed: !existsSync('/etc/systemd/system/hermitbox-postgres.service'),
      },
      {
        item: 'control and edge units',
        needed: !existsSync('/etc/systemd/system/hermitbox-control.service'),
      },
      ...(domain === 'localhost'
        ? []
        : [
            {
              item: 'managed API TLS',
              needed: !existsSync(
                `/etc/systemd/system/${API_TLS_UNIT}.service`,
              ),
            },
          ]),
      {
        item: 'local hermitboxd enrollment',
        needed: !existsSync('/etc/hermitboxd/hermitboxd.toml'),
      },
    ],
  }
}
async function until(
  work: () => Promise<boolean>,
  what: string,
  waitMs = 2 * MINUTE_MS,
) {
  const deadline = performance.now() + waitMs
  let lastError: string | undefined
  while (performance.now() < deadline) {
    try {
      if (await work()) return
    } catch (error) {
      const code = (error as { code?: unknown }).code
      lastError =
        typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)
          ? code
          : error instanceof Error
            ? error.name
            : 'error'
    }
    await Bun.sleep(SECOND_MS)
  }
  const detail = lastError ? ` (last ${lastError})` : ''
  throw new Error(
    `Timed out waiting for ${what}${detail}; inspect its service journal`,
  )
}
function prepareDirectory(path: string, mode: number) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && (!entry.isDirectory() || entry.uid !== 0))
    throw new Error('A managed directory is not a root-owned directory')
  mkdirSync(path, { recursive: true, mode })
  chmodSync(path, mode)
}
async function installServerAssets(assets: string) {
  for (const [path, mode] of [
    ['/etc/hermitbox', 0o700],
    [FLEET_HANDOUT_DIR, 0o755],
    ['/var/lib/hermitboxd', 0o700],
    // Process sandboxes start their agent and its namespace helper from here as the pool's users,
    // so it is 0755 whatever the installer's umask made it.
    [dirname(nodeSchema['x-hermitbox-agent'].defaultBinary), 0o755],
  ] as const)
    prepareDirectory(path, mode)
  // apt can take minutes on a fresh host: a person watches it as a step, never a still screen.
  const missing = [
    !Bun.which('docker') && 'Docker',
    !Bun.which('nft') && 'nftables',
  ]
    .filter(Boolean)
    .join(' and ')
  const host = streamProgress().step(
    missing ? `Installing ${missing}` : 'Configuring Docker',
    missing ? `Installed ${missing}` : 'Configured Docker',
  )
  await configureHostRuntime(runInstallCommand)
  host.done()
  const installing = streamProgress().step(
    'Installing Hermitbox',
    'Installed Hermitbox',
  )
  if (Bun.spawnSync(['id', '-u', 'hermitbox']).exitCode !== 0)
    await runInstallCommand([
      'useradd',
      '--system',
      '--home-dir',
      '/var/lib/hermitbox',
      '--create-home',
      '--shell',
      '/usr/sbin/nologin',
      'hermitbox',
    ])
  for (const name of [
    'hermitboxd',
    'hermitbox-agent',
    'hermitbox-control',
    'hermitbox-edge',
  ]) {
    chmodSync(join(assets, name), 0o755)
    const version = Bun.spawnSync([join(assets, name), '--version'])
    if (
      version.exitCode !== 0 ||
      version.stdout.toString().trim() !== `${name} ${HERMITBOX_VERSION}`
    )
      throw new Error('Release binary version mismatch')
  }
  const changed = new Set<string>()
  // Control can read public release artifacts without access to the daemon's 0700 identity tree.
  if (installBinary(join(assets, 'hermitboxd'), FLEET_HERMITBOXD_BIN))
    changed.add('hermitbox-control')
  for (const [source, suffix] of [
    ['hermitboxd.sig', '.sig'],
    [BOOTSTRAP_SIGNATURE_ASSET, BOOTSTRAP_SIGNATURE_SUFFIX],
  ])
    if (
      writeChanged(
        `${FLEET_HERMITBOXD_BIN}${suffix}`,
        readFileSync(join(assets, source as string)),
        0o644,
      )
    )
      changed.add('hermitbox-control')
  if (
    installBinary(
      join(assets, 'hermitbox-agent'),
      nodeSchema['x-hermitbox-agent'].defaultBinary,
    )
  )
    changed.add('hermitboxd')
  // The root VM worker finds the release's VM descriptor beside the agent (src/config/vm.rs).
  if (
    installVmDescriptor(
      assets,
      join(
        dirname(nodeSchema['x-hermitbox-agent'].defaultBinary),
        'vm-bundle.json',
      ),
    )
  )
    changed.add('hermitboxd')
  for (const name of ['hermitbox-control', 'hermitbox-edge'])
    if (installBinary(join(assets, name), `/opt/hermitbox/${name}`))
      changed.add(name)
  mkdirSync('/var/lib/hermitboxd', { recursive: true, mode: 0o700 })
  chmodSync('/var/lib/hermitboxd', 0o700)
  if (
    installBinary(
      join(assets, 'hermitboxd'),
      '/var/lib/hermitboxd/bin/hermitboxd',
    )
  )
    changed.add('hermitboxd')
  writeChanged(
    '/var/lib/hermitboxd/bin/hermitboxd.sig',
    readFileSync(join(assets, 'hermitboxd.sig')),
    0o644,
  )
  writeChanged(
    `/var/lib/hermitboxd/bin/hermitboxd${BOOTSTRAP_SIGNATURE_SUFFIX}`,
    readFileSync(join(assets, BOOTSTRAP_SIGNATURE_ASSET)),
    0o644,
  )
  const link = '/usr/local/bin/hermitboxd'
  if (
    !existsSync(link) ||
    (lstatSync(link).isSymbolicLink() &&
      readlinkSync(link) !== '/var/lib/hermitboxd/bin/hermitboxd')
  ) {
    if (existsSync(link))
      throw new Error(
        'Existing hermitboxd is not the managed binary; move it before up',
      )
    symlinkSync('/var/lib/hermitboxd/bin/hermitboxd', link)
  }
  // Process sandboxes in namespaces of their own: the helper beside the agent and, under Ubuntu's
  // AppArmor rule, the profile that lets exactly that helper take a user namespace.
  const agent = nodeSchema['x-hermitbox-agent'].defaultBinary
  if (
    await installNamespaceHelper(
      join(assets, NAMESPACE_HELPER_ASSET),
      dirname(agent),
      runInstallCommand,
    )
  )
    changed.add('hermitboxd')
  if (await reconcileNamespaceProfile(link, agent, runInstallCommand))
    changed.add('hermitboxd')
  // The wasm tier's agentOS, where the release has one for this machine.
  if (await installAgentos(assets, DEFAULT_AGENTOS)) changed.add('hermitboxd')
  const archive = join(assets, 'hermitbox-control-assets.tar.gz')
  const hash = await Bun.file(archive)
    .arrayBuffer()
    .then((b) => new Bun.CryptoHasher('sha256').update(b).digest('hex'))
  if (
    !existsSync('/opt/hermitbox/.assets.sha256') ||
    readFileSync('/opt/hermitbox/.assets.sha256', 'utf8') !== hash
  ) {
    await runInstallCommand(['tar', '-xzf', archive, '-C', '/opt/hermitbox'])
    writeChanged('/opt/hermitbox/.assets.sha256', hash, 0o644)
    changed.add('hermitbox-control')
  }
  installing.done(`${HERMITBOX_VERSION} for ${HOST_MACHINE}`)
  return {
    changed,
    hasVmDescriptor: existsSync(join(assets, 'vm-bundle.json')),
  }
}
export async function up(args: string[]) {
  const saved = flag.has(args, '--check')
    ? {}
    : readEnvironment('/etc/hermitbox/control.env')
  const image = flag.has(args, '--image')
  const domain = serverDomain(
    flag.value(args, '--domain') ??
      saved.HERMITBOX_PUBLIC_DOMAIN ??
      process.env.HERMITBOX_DOMAIN ??
      'localhost',
    saved,
    image,
  )
  if (
    saved.HERMITBOX_PUBLIC_DOMAIN &&
    serverDomain(saved.HERMITBOX_PUBLIC_DOMAIN, saved, image) !== domain
  )
    throw new Error(
      'The existing domain is immutable; migrate public address assignments before changing it',
    )
  const plan = upPlan(domain)
  if (!(plan.architecture in RELEASE_MACHINES))
    throw new Error(
      `This release is built for x86_64 and aarch64; detected ${plan.architecture}. Run Hermitbox on one of them`,
    )
  if (flag.has(args, '--check')) {
    if (!image) return plan
    const { reference, origin } = imageChoice(args)
    // Check mode reads nothing remote: the release's digest is resolved and verified at install.
    return {
      ...plan,
      image: reference,
      imageSource: origin === 'release' ? 'release digest' : 'operator',
    }
  }
  if (!plan.linux)
    throw new Error('Linux is required; run Hermitbox on a Linux host')
  if (!plan.systemd)
    throw new Error(
      'A systemd host is required by this installer; run the release image with docker run instead',
    )
  if (!plan.root)
    throw new Error('The server installer requires root; run sudo hermitbox up')
  if (image) return upImage(args, domain, runInstallCommand)
  announce('server')
  const checking = streamProgress().step(
    'Checking this host',
    'Checked this host',
  )
  const apiTls = managedApiTls(domain, saved)
  const pebble = apiTls ? pebbleOptions() : undefined
  checkHostRuntime()
  checking.done()
  // Version probes execute from a private directory on the server binary filesystem (tmp may be noexec).
  prepareDirectory('/opt/hermitbox', 0o755)
  const { changed, hasVmDescriptor } = await withServerRelease(
    flag.value(args, '--from-dir'),
    '/opt/hermitbox',
    installServerAssets,
  )
  const starting = streamProgress().step(
    'Starting Hermitbox',
    'Started Hermitbox',
  )
  if (apiTls && (await configureApiTls(domain, pebble, runInstallCommand)))
    changed.add(API_TLS_UNIT)
  const config = await configurations(domain, '/etc/hermitbox', apiTls)
  if (config.changed) changed.add('hermitbox-control')
  if (config.edgeChanged) changed.add('hermitbox-edge')
  const docker = Bun.which('docker') as string
  for (const name of ['postgres', 'store'] as const) {
    const inspect = Bun.spawnSync([
      docker,
      'inspect',
      '--format',
      '{{index .Config.Labels "hermitbox.service"}}',
      `hermitbox-${name}`,
    ])
    if (inspect.exitCode === 0 && inspect.stdout.toString().trim() !== name)
      throw new Error(
        `Container hermitbox-${name} is not owned by this installer`,
      )
    if (
      Bun.spawnSync([docker, 'volume', 'inspect', `hermitbox-${name}`])
        .exitCode !== 0
    )
      await runInstallCommand([docker, 'volume', 'create', `hermitbox-${name}`])
    const image = await localStorageImage(name, docker, runInstallCommand)
    if (
      writeChanged(
        `/etc/systemd/system/hermitbox-${name}.service`,
        container(name, docker, image),
        0o644,
      )
    )
      changed.add(`hermitbox-${name}`)
  }
  for (const name of ['control', 'edge'] as const)
    if (
      writeChanged(
        `/etc/systemd/system/hermitbox-${name}.service`,
        service(name, apiTls),
        0o644,
      )
    )
      changed.add(`hermitbox-${name}`)
  // Before the reload: an enrolled server's hermitboxd restarts below under the unit this release ships.
  if (nodeUnits('/usr/local/bin/hermitboxd')) changed.add('hermitboxd')
  await runInstallCommand(['systemctl', 'daemon-reload'])
  const units = [
    'hermitbox-postgres',
    'hermitbox-store',
    'hermitbox-control',
    'hermitbox-edge',
    ...(apiTls ? [API_TLS_UNIT] : []),
  ]
  const start = async (unit: string) => {
    if (changed.has(unit) && active(unit))
      await runInstallCommand(['systemctl', 'restart', unit])
    else await runInstallCommand(['systemctl', 'enable', '--now', unit])
  }
  for (const unit of units) if (unit !== API_TLS_UNIT) await start(unit)
  const control = config.control
  await until(async () => {
    const r = await fetch('http://127.0.0.1:8081/fleet/v1/summary', {
      headers: { authorization: `Bearer ${control.HERMITBOX_OPERATOR_TOKEN}` },
    })
    return r.ok
  }, 'control')
  if (apiTls) {
    // Caddy asks for the certificate as it starts, through the edge's TLS front, which opens once
    // control answers it: started earlier, a failed first try waits a minute for the next.
    await until(edgeTlsFront, 'the edge on TCP 443')
    await start(API_TLS_UNIT)
  }
  await until(async () => {
    await ensureBucket({
      endpoint: control.S3_ENDPOINT as string,
      bucket: control.S3_BUCKET as string,
      accessKeyId: control.S3_ACCESS_KEY as string,
      secretAccessKey: control.S3_SECRET_KEY as string,
    })
    return true
  }, 'the S3 bucket')
  // An explicit `--allow-image` list is the operator's; otherwise the node gets the default.
  const allow = args.flatMap((v, i) =>
    v === '--allow-image' && args[i + 1] ? [args[i + 1] as string] : [],
  )
  const images = defaultAllowedImages(hasVmDescriptor)
  if (!existsSync('/etc/hermitboxd/hermitboxd.toml')) {
    const r = await fetch('http://127.0.0.1:8081/fleet/v1/tokens', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${control.HERMITBOX_OPERATOR_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ region: 'default' }),
    })
    if (!r.ok) throw new Error('Local enrollment token refused')
    const body = (await r.json()) as OperatorToken
    if (
      !('joinToken' in body) ||
      typeof body.joinToken !== 'string' ||
      !body.joinToken
    )
      throw new Error('The control service did not supply a local join token')
    const agentPublicOrigin = serverAgentPublicOrigin(
      control.HERMITBOX_PUBLIC_URL,
    )
    await runInstallCommand(
      [
        '/usr/local/bin/hermitboxd',
        'join',
        '--address',
        '127.0.0.1',
        ...(agentPublicOrigin
          ? ['--agent-public-origin', agentPublicOrigin]
          : []),
        ...(allow.length ? allow : images).flatMap((p) => ['--allow-image', p]),
      ],
      true,
      [body.token, body.joinToken],
      `${body.joinToken}\n`,
    )
    if (!allow.length) recordDefaultImages(images)
  } else {
    if (!allow.length && refreshDefaultImages(images)) changed.add('hermitboxd')
    const agentPublicOrigin = serverAgentPublicOrigin(
      control.HERMITBOX_PUBLIC_URL,
    )
    if (agentPublicOrigin && ensureAgentPublicOrigin(agentPublicOrigin))
      changed.add('hermitboxd')
  }
  if (existsSync('/etc/hermitboxd/hermitboxd.toml')) {
    await runInstallCommand([
      '/usr/local/bin/hermitboxd',
      'reserve-ports',
      '--config',
      '/etc/hermitboxd/hermitboxd.toml',
    ])
    if (changed.has('hermitboxd') && active('hermitboxd'))
      await runInstallCommand(['systemctl', 'restart', 'hermitboxd'])
    else await runInstallCommand(['systemctl', 'enable', '--now', 'hermitboxd'])
  }
  await until(async () => {
    const r = await fetch('http://127.0.0.1:8081/fleet/v1/nodes', {
      headers: { authorization: `Bearer ${control.HERMITBOX_OPERATOR_TOKEN}` },
    })
    const b = (await r.json()) as { nodes: Array<{ health: string }> }
    return b.nodes.some((n) => n.health === 'healthy')
  }, 'the local node heartbeat')
  if (apiTls)
    await until(
      () => apiTlsReady(domain, pebble?.root),
      `HTTPS for ${domain}; check its public DNS and TCP 443 and the ${API_TLS_UNIT} journal`,
      API_TLS_WAIT_MS,
    )
  starting.done('as systemd services')
  const report = {
    version: HERMITBOX_VERSION,
    domain,
    api: control.HERMITBOX_PUBLIC_URL ?? 'http://127.0.0.1:8082',
    units: [...units, 'hermitboxd'],
    undo: [
      `systemctl disable --now ${apiTls ? `${API_TLS_UNIT} ` : ''}hermitbox-edge hermitbox-control hermitboxd hermitbox-store hermitbox-postgres`,
      'Remove /etc/systemd/system/hermitbox-*.service and run systemctl daemon-reload',
      'Remove /opt/hermitbox and /etc/hermitbox after saving credentials/backups',
      'Explicit data removal: docker volume rm hermitbox-postgres hermitbox-store; remove /var/lib/hermitboxd only after saving sandbox data',
      namespaceProfileUndo(),
      'Docker and nftables remain installed; Docker daemon.json remains configured',
    ],
  }
  const probe = await hostProbe('/usr/local/bin/hermitboxd')
  const credentials = () =>
    installClientConfig({
      url: report.api,
      key: control.HERMITBOX_BOOTSTRAP_API_KEY as string,
    })
  const run = 'hermitbox run --image alpine:3.22 -- echo hello'
  // The node runs every tier its host measures on (`runtime = "auto"`), wasm included once
  // agentOS is installed.
  const tiers = Object.entries(probe.tiers)
    .filter(([, measured]) => measured.state === 'on')
    .map(([tier]) => tier)
  if (
    process.stdout.isTTY &&
    printSummary({
      version: report.version,
      preset: 'server',
      apiUrl: report.api,
      tiers,
      probe,
      credentialPath: credentials(),
      supervision: `systemd units ${report.units.join(', ')}`,
      next: [
        `export HERMITBOX_API_URL=${report.api}`,
        'export HERMITBOX_API_KEY=$(hermitbox config key)',
        `export HERMITBOX_PUBLIC_DOMAIN=${domain}`,
        run,
      ],
    })
  )
    return
  console.log(
    JSON.stringify({ tiers, capabilities: capabilitySummary(probe) }, null, 2),
  )
  const credentialPath = credentials()
  console.log(JSON.stringify({ ...report, credentialPath }, null, 2))
  console.log(`export HERMITBOX_API_URL=${report.api}`)
  // The key stays in the private credential file; output that a log keeps never carries it.
  console.log('export HERMITBOX_API_KEY=$(hermitbox config key)')
  console.log(`export HERMITBOX_PUBLIC_DOMAIN=${domain}`)
  console.log(run)
}
