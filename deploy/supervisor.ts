// SPDX-License-Identifier: AGPL-3.0-only
/** One-image supervisor. Control remains the lifecycle owner, edge owns ingress and hermitboxd owns
 * workloads. Embedded services listen on loopback; the gateway is the only public listener. */
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { join } from 'node:path'
import { writeClientConfig } from '../cli/src/client-config.ts'
import { loadConfig } from '../control/src/config.ts'
import { MINUTE_MS, SECOND_MS } from '../control/src/durations.ts'
import { HTTP_FRONT_PORT } from '../control/src/edge-headers.ts'
import { guarantees } from '../control/src/guarantees.ts'
import { THRESHOLDS } from '../control/src/health.ts'
import { type Isolation, nodeIsolations } from '../control/src/isolation.ts'
import { startControl } from '../control/src/main.ts'
import {
  createToken,
  heldBack,
  nodeSummaries,
} from '../control/src/registry.ts'
import { startEdge } from '../edge/src/agent.ts'
import { edgeConfig } from '../edge/src/config.ts'
import { front } from '../edge/src/front.ts'
import { containerContext } from './host-context.ts'
import { capabilitySummary, hostProbe } from './host-probe.ts'
import { imagePortRange } from './image-network.ts'
import {
  capacitySection,
  createPrivateFile,
  credentials,
  embedded,
  HOST_PROBLEMS,
  IMAGE_NODE_CONFIG,
  privateLog,
  publicOrigin,
  supervisedCommand,
  until,
} from './image-state.ts'
import { imageRuntime } from './image-tier.ts'
import { bundleBinary, localLayout } from './local-layout.ts'
import { type ProcessLimits, processStart } from './supervisor-process.ts'

let startupStage = 'configuration',
  diagnosticRoot: string | undefined
let cleanup = async () => {}
async function serve() {
  const layout = await localLayout()
  const root = layout.root
  const publicPort = Number(process.env.PORT ?? 8080)
  const origin = publicOrigin(process.env, publicPort)
  startupStage = 'credentials'
  const values = await credentials(root),
    children: Bun.Subprocess[] = []
  diagnosticRoot = root
  startupStage = 'runtime'
  const tier = imageRuntime(process.env.HERMITBOX_RUNTIME)
  let servedTiers: readonly Isolation[] = tier === 'auto' ? [] : [tier]
  if (tier !== 'auto') {
    const measured = await hostProbe(layout.hermitboxd, {
      ...process.env,
      HERMITBOX_AGENTOS_DISTRIBUTION: layout.agentos,
    })
    const capability = measured.tiers[tier]
    if (!capability)
      throw new Error(
        `The host probe did not report the requested ${tier} tier`,
      )
    if (capability.state !== 'on')
      throw new Error(
        `${tier} tier is off: ${capability.evidence}; ${capability.action}`,
      )
  }
  const boundary =
    tier === 'wasm'
      ? 'virtual kernel; shared sidecar'
      : tier === 'container'
        ? 'container namespaces and cgroups'
        : process.getuid?.() === 0
          ? 'per-sandbox UIDs'
          : 'shared UID'
  let memory = totalmem()
  try {
    const limit = Number(
      readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(),
    )
    if (Number.isFinite(limit)) memory = Math.min(memory, limit)
  } catch {}
  const reservedMemory = Number(
    process.env.HERMITBOX_RESERVED_MEMORY_MB ??
      Math.max(256, Math.min(2048, Math.floor(memory / (1024 * 1024 * 4)))),
  )
  const reservedCpu = Number(
    process.env.HERMITBOX_RESERVED_CPU_MILLIS ??
      Math.min(1000, Math.floor((availableParallelism() * 1000) / 4)),
  )
  const stopChildren = async () => {
    for (const child of children.toReversed())
      if (child.exitCode === null) child.kill('SIGTERM')
    await Promise.race([
      Promise.all(children.map((child) => child.exited)),
      Bun.sleep(10 * SECOND_MS),
    ])
    for (const child of children)
      if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.allSettled(children.map((child) => child.exited))
    if (layout.local) {
      try {
        unlinkSync(join(layout.runtime, 'supervisor.json'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  cleanup = stopChildren
  const recordProcess = (ready: boolean, processLimits?: ProcessLimits) => {
    if (layout.local)
      createPrivateFile(
        join(layout.runtime, 'supervisor.json'),
        JSON.stringify({
          pid: process.pid,
          start: processStart(process.pid),
          bundle: process.env.HERMITBOX_BUNDLE_DIR,
          state: root,
          ready,
          ...(ready
            ? {
                controlPort: layout.ports.control,
                operatorPort: layout.ports.operator,
              }
            : {}),
          processLimits,
        }),
        true,
      )
  }
  recordProcess(false)
  let stop = stopChildren
  let stopping = false
  const shutdown = async (code: number) => {
    if (stopping) return
    stopping = true
    await stop()
    process.exit(code)
  }
  process.once('SIGTERM', () => {
    void shutdown(0)
  })
  process.once('SIGINT', () => {
    void shutdown(0)
  })
  startupStage = 'storage'
  const storage = await embedded(root, values, children, {
    runtime: layout.runtime,
    storePort: layout.ports.store,
    local: layout.local,
  })
  startupStage = 'control'
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: storage.database,
    HERMITBOX_CA_CERT: values.caCert,
    HERMITBOX_CA_KEY: values.caKey,
    HERMITBOX_OPERATOR_TOKEN: values.operator,
    ...(values.providerSealKey
      ? { HERMITBOX_PROVIDER_SEAL_KEY: values.providerSealKey }
      : {}),
    HERMITBOX_EDGE_TOKEN: values.edge,
    HERMITBOX_BOOTSTRAP_API_KEY:
      process.env.HERMITBOX_BOOTSTRAP_API_KEY || values.key,
    HERMITBOX_SECRET_KEYS: values.secrets,
    HERMITBOX_ARCHIVE_KEYS: process.env.HERMITBOX_ARCHIVE_KEYS?.trim()
      ? process.env.HERMITBOX_ARCHIVE_KEYS
      : values.archiveKeys,
    HERMITBOX_DEFAULT_ISOLATION:
      process.env.HERMITBOX_DEFAULT_ISOLATION ??
      (tier === 'auto' ? undefined : tier),
    HERMITBOX_PUBLIC_URL: origin,
    HERMITBOX_DEPLOYMENT: 'hermitbox',
    HERMITBOX_NODE_LISTEN: `127.0.0.1:${layout.ports.fleet}`,
    HERMITBOX_OPERATOR_LISTEN: `127.0.0.1:${layout.ports.operator}`,
    HERMITBOX_API_LISTEN: `127.0.0.1:${layout.ports.control}`,
    HERMITBOX_HEARTBEAT_SECONDS: '1',
    HERMITBOX_SUSPEND: 'on',
    S3_ENDPOINT: storage.s3.endpoint,
    S3_BUCKET: storage.s3.bucket,
    S3_ACCESS_KEY: storage.s3.accessKeyId,
    S3_SECRET_KEY: storage.s3.secretAccessKey,
  })
  const control = await startControl(config, {
    welcomeBoundary:
      tier === 'auto' ? 'per-sandbox isolation and guarantees' : boundary,
    gatewayHealth: () =>
      Response.json({
        status: 'ok',
        isolation: servedTiers[0] ?? tier,
        tiers: servedTiers,
        sharedUid: tier === 'wasm' || process.getuid?.() !== 0,
      }),
  })
  const nodeRoot = join(root, 'node'),
    identity = join(layout.private, 'fleet')
  mkdirSync(nodeRoot, { recursive: true, mode: 0o711 })
  mkdirSync(identity, { recursive: true, mode: 0o700 })
  writeFileSync(join(identity, 'ca.pem'), values.caCert, { mode: 0o600 })
  const tokenPath = join(identity, 'token')
  if (!existsSync(join(nodeRoot, 'identity', 'node.json'))) {
    const token = await createToken(control.db, {
      regionKey: 'default',
      ttlSeconds: 600,
      createdBy: 'image',
    })
    writeFileSync(tokenPath, token.token, { mode: 0o600 })
  }
  const nodeConfig = join(layout.private, IMAGE_NODE_CONFIG)
  const user =
    process.getuid?.() === 0
      ? '1000:1000'
      : `${process.getuid?.()}:${process.getgid?.() || process.getuid?.()}`
  createPrivateFile(
    nodeConfig,
    `deployment_id = "hermitbox"
runtime = "${tier}"
state_dir = ${JSON.stringify(nodeRoot)}
[api]
listen = "127.0.0.1:${layout.ports.node}"
[ops]
listen = "127.0.0.1:${layout.ports.ops}"
[fleet]
url = "https://127.0.0.1:${layout.ports.fleet}"
ca = ${JSON.stringify(join(identity, 'ca.pem'))}
enrollment_token_file = ${JSON.stringify(tokenPath)}
heartbeat_seconds = 1
${capacitySection(
  existsSync(nodeConfig) ? readFileSync(nodeConfig, 'utf8') : undefined,
  tier !== 'container'
    ? { memoryMb: reservedMemory, cpuMillis: reservedCpu }
    : undefined,
)}
${layout.local && (containerContext() || process.env.HERMITBOX_LOCAL_ENGINE_SOCKET) ? `[docker]\n${containerContext() ? 'enabled = false' : `socket = ${JSON.stringify(process.env.HERMITBOX_LOCAL_ENGINE_SOCKET)}`}` : ''}
[wasm]
distribution = ${JSON.stringify(layout.agentos)}
${layout.local && process.env.HERMITBOX_LOCAL_LAUNCHER ? `launcher_executable = ${JSON.stringify(process.env.HERMITBOX_LOCAL_LAUNCHER)}` : ''}
[workloads]
agent_binary = ${JSON.stringify(layout.agent)}
agent_public_origin = ${JSON.stringify(origin)}
user = "${user}"
allowed_images = ["alpine:", "ghcr.io/", "docker.io/", "mirror.gcr.io/"]
[network]
port_range = ${JSON.stringify(imagePortRange(nodeConfig))}
edge_ips = ["127.0.0.1"]
control_ips = ["127.0.0.1"]
`,
    true,
  )
  startupStage = 'enrollment'
  const previousSessions = new Set(
    (await nodeSummaries(control.db, THRESHOLDS)).map(
      (node) => node.session_id,
    ),
  )
  const log = privateLog(root, 'node')
  children.push(
    Bun.spawn(
      supervisedCommand([layout.hermitboxd, 'serve', '--config', nodeConfig]),
      {
        stdout: log,
        stderr: log,
      },
    ),
  )
  let features: readonly string[] = []
  await until(
    'Local node',
    async () => {
      const nodes = await nodeSummaries(control.db, THRESHOLDS)
      const node = nodes.find(
        (node) =>
          node.derivedHealth === 'healthy' &&
          node.session_id !== null &&
          !previousSessions.has(node.session_id) &&
          node.api_address === `127.0.0.1:${layout.ports.node}` &&
          !heldBack(node, false, config.heartbeatSeconds),
      )
      if (!node) return false
      features = node.features
      return true
    },
    (2 * MINUTE_MS) / SECOND_MS,
  )
  servedTiers = nodeIsolations(features)
  if (servedTiers.includes('container')) {
    const isolate = Bun.spawn(
      [layout.hermitboxd, 'isolate', '--config', nodeConfig],
      {
        stdout: 'ignore',
        stderr: privateLog(root, 'isolate'),
      },
    )
    if (await isolate.exited) {
      if (tier !== 'auto')
        throw new Error(
          'Container tier host firewall policy could not be installed',
        )
      console.log(
        'host-firewall is off; requests requiring host-firewall are refused',
      )
    }
  }
  await control.runtime.refreshRegistry()
  const ingress = edgeConfig({
    ...process.env,
    HERMITBOX_CONTROL_URL: control.apiUrl,
    HERMITBOX_EDGE_TOKEN: values.edge,
    HERMITBOX_EDGE_HOST: '127.0.0.1',
    HERMITBOX_EDGE_METRICS_HOST: '127.0.0.1',
    HERMITBOX_EDGE_HTTP_ONLY: '1',
  })
  const edge = await startEdge({
    ...ingress,
    httpPort: 0,
    metricsPort: 0,
  })
  if (control.edge.agents) {
    control.edge.agents.localOrigin = origin
    control.edge.agents.localGatewayOrigin = `http://127.0.0.1:${publicPort}`
  }
  edge.agents.useControl(control.apiUrl)
  const probe = await hostProbe(layout.hermitboxd, process.env, nodeConfig)
  // The address and the first key are in the log before /healthz first answers, so a
  // platform that waits for health finds them there.
  if (!layout.local)
    console.log(
      JSON.stringify({
        apiUrl: origin,
        tiers: servedTiers,
        capabilities: capabilitySummary(probe),
      }),
    )
  const printed = join(layout.private, 'key-printed')
  if (
    !layout.local &&
    !process.env.HERMITBOX_BOOTSTRAP_API_KEY &&
    !existsSync(printed)
  ) {
    createPrivateFile(printed, 'printed\n')
    console.log(JSON.stringify({ apiUrl: origin, apiKey: values.key }))
  }
  startupStage = 'gateway'
  const gateway = await front({
    host: layout.host,
    port: publicPort,
    kind: 'http',
    routePort: HTTP_FRONT_PORT,
    agents: edge.agents,
    table: edge.table,
    gate: edge.gate,
    hold: edge.hold,
    holdMs: ingress.holdMs,
    greetingMs: ingress.greetingMs,
    bufferBytes: ingress.bufferBytes,
    metrics: edge.metrics,
    session: () => {},
    control: {
      destination: edge.agents.destination() as string,
      paths: /^\//,
      hostname: new URL(origin).hostname,
    },
  })
  stop = async () => {
    gateway.closeClients()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await edge.stop()
    await control.stop()
    await stopChildren()
  }
  cleanup = stop
  for (const child of children)
    void child.exited.then(() => {
      if (!stopping) void shutdown(1)
    })
  console.log(
    `hermitbox listening on ${publicPort}; tiers=${servedTiers.join(',')}; ${tier === 'auto' ? 'per-sandbox isolation and guarantees' : boundary}`,
  )
  const observed = servedTiers.includes('process')
    ? guarantees(features, 'process')
    : undefined
  recordProcess(
    true,
    observed && {
      'memory-limit': observed['memory-limit'],
      'cpu-limit': observed['cpu-limit'],
    },
  )
  if (layout.local && process.env.HERMITBOX_CLIENT_CONFIG)
    writeClientConfig(
      { url: origin, key: values.key },
      process.env.HERMITBOX_CLIENT_CONFIG,
    )
}
if (process.argv.length > 2) {
  const child = Bun.spawn(
    [bundleBinary('hermitboxd', '/hermitboxd'), ...process.argv.slice(2)],
    {
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  process.exit(await child.exited)
}
await serve().catch(async (error: unknown) => {
  await cleanup()
  if (diagnosticRoot) {
    try {
      const fd = privateLog(diagnosticRoot, 'startup')
      try {
        ftruncateSync(fd, 0)
        writeFileSync(
          fd,
          String(
            error instanceof Error ? error.stack : 'Unknown startup failure',
          ).slice(0, 16 * 1024),
        )
      } finally {
        closeSync(fd)
      }
    } catch {}
  }
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : ''
  console.error(
    JSON.stringify({
      error: 'startup_failed',
      stage: startupStage,
      ...(/^[A-Z][A-Z0-9_]{0,47}$/.test(code) ? { code } : {}),
      // A host problem the image names itself says what to change; other messages stay private.
      ...(HOST_PROBLEMS.includes(code) && error instanceof Error
        ? { message: error.message }
        : {}),
    }),
  )
  process.exit(1)
})
