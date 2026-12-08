// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Container backend boundary and capability policy shared across control and
 * remote adapters (`start`, `inspect`, `address`, `wait`, `signal`, `sleep`,
 * `wake`, `destroy` with generation fencing, `exec`, `logs`, and inactivity
 * timeouts). A request asking for an isolation tier, guarantee, bind, or policy
 * a backend cannot provide is refused by name, never degraded in silence.
 *
 * This module defines the portable backend contract and refusal checks; it does
 * not implement container runtimes or talk to cloud provider APIs.
 */

import type { components } from './generated/api.ts'

export type Isolation = components['schemas']['MakeRequest']['isolation'] &
  string
export type Guarantee = NonNullable<
  components['schemas']['MakeRequest']['require']
>[number]
export type BackendView = components['schemas']['SandboxBackend']
export type BackendEngine = BackendView['engine']
export type ContainerTool = NonNullable<
  components['schemas']['MakeRequest']['requiredTools']
>[number]

export type ContainerEgressMode = 'none' | 'hostname-proxy' | 'cidr-firewall'
export type ContainerSnapshotMode =
  | 'none'
  | 'directory-backup'
  | 'container-snapshot'
  | 'full'

export type ContainerSignal = 'SIGTERM' | 'SIGKILL' | 'SIGINT'

export type ContainerBackendCapabilities = {
  readonly engine: BackendEngine
  readonly rootless: boolean
  readonly isolations: readonly Isolation[]
  readonly guarantees: Readonly<Record<Guarantee, boolean>>
  readonly localBinds: boolean
  readonly arbitraryImages: boolean
  readonly tools: readonly ContainerTool[]
  readonly egress: ContainerEgressMode
  readonly snapshots: ContainerSnapshotMode
  readonly exec: boolean
  readonly pty: boolean
  readonly tcpPorts: boolean
  readonly inactivitySleep: boolean
}

export type ContainerBackendErrorCode =
  | 'unsupported_isolation'
  | 'unsupported_guarantee'
  | 'unsupported_capability'
  | 'unsupported_egress'
  | 'unsupported_image'
  | 'unsupported_resources'
  | 'generation_fenced'
  | 'not_found'
  | 'not_running'
  | 'backend_failed'

export class ContainerBackendError extends Error {
  constructor(
    readonly code: ContainerBackendErrorCode,
    message: string,
    readonly missing?: string,
    readonly remediation?: string,
  ) {
    super(message)
    this.name = 'ContainerBackendError'
  }
}

export type ContainerLocalBind = {
  hostPath: string
  containerPath: string
  readOnly?: boolean
}

export type ContainerPortSpec = {
  name: string
  port: number
  protocol?: 'tcp' | 'udp'
  audience?: 'public' | 'private'
}

export type ContainerEgressSpec = {
  allow?: readonly string[]
  deny?: readonly string[]
}

export type ContainerResourcesSpec = {
  cpuMillis?: number | null
  cpuWeight?: number | null
  memoryMb?: number
  diskMb?: number | null
}

export type ContainerStartSpec = {
  id: string
  generation: number
  isolation?: Isolation
  image?: string
  snapshotId?: string
  entrypoint?: readonly string[]
  env?: Readonly<Record<string, string>>
  secrets?: Readonly<Record<string, string>>
  workdir?: string
  ports?: readonly ContainerPortSpec[]
  network?: 'internet' | 'none'
  egress?: ContainerEgressSpec
  resources?: ContainerResourcesSpec
  units?: number
  idleSeconds?: number
  localBinds?: readonly ContainerLocalBind[]
  requiredGuarantees?: readonly Guarantee[]
  requiredTools?: readonly ContainerTool[]
  labels?: Readonly<Record<string, string>>
}

export type ContainerEndpoint = {
  port: number
  url: string
  host: string
  protocol: 'http' | 'https' | 'tcp'
}

export type ContainerState =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'sleeping'
  | 'failed'

export type ContainerInspection = {
  id: string
  generation: number
  state: ContainerState
  backend: BackendView
  isolation: Isolation
  guarantees: Readonly<Record<Guarantee, boolean>>
  image?: string
  lastChangeMs?: number
  exitCode?: number
}

export type ContainerHandle = ContainerInspection & {
  endpoints: Readonly<Record<number, ContainerEndpoint>>
}

export type ContainerExecRequest = {
  command: string | readonly string[]
  cwd?: string
  env?: Readonly<Record<string, string>>
  stdin?: string | Uint8Array
  timeoutSeconds?: number
}

export type ContainerExecResult = {
  code: number | null
  stdout: string
  stderr: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  timedOut: boolean
  killed: boolean
  durationMs: number
}

export type ContainerLogsOptions = {
  tail?: number
  since?: string
}

export type ContainerSnapshotRecord = {
  id: string
  sizeBytes: number
  at: string
  dir: string
}

export interface ContainerBackend {
  readonly capabilities: ContainerBackendCapabilities
  validate(spec: ContainerStartSpec): void
  start(spec: ContainerStartSpec): Promise<ContainerHandle>
  inspect(id: string): Promise<ContainerInspection | null>
  address(id: string, port: number): Promise<ContainerEndpoint>
  wait(
    id: string,
    options?: {
      ports?: readonly number[]
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<void>
  signal(
    id: string,
    signal: ContainerSignal,
    generation?: number,
  ): Promise<void>
  sleep(id: string, generation?: number): Promise<void>
  wake(id: string, generation?: number): Promise<ContainerHandle>
  destroy(id: string, generation?: number): Promise<void>
  exec(id: string, request: ContainerExecRequest): Promise<ContainerExecResult>
  logs(id: string, options?: ContainerLogsOptions): Promise<string>
  setInactivityTimeout(id: string, idleSeconds: number): Promise<void>
  snapshot?(id: string): Promise<ContainerSnapshotRecord>
  restore?(id: string, snapshotId: string, generation?: number): Promise<void>
  deleteSnapshot?(snapshotId: string): Promise<boolean>
}

const IPV4_OR_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?$/
const IPV6_LITERAL = /^\[?[0-9a-fA-F:]+:[0-9a-fA-F:]*(?:\/\d{1,3})?\]?$/

export function isIpOrCidr(entry: string): boolean {
  const trimmed = entry.trim()
  if (!trimmed) return false
  if (trimmed.includes('/')) return true
  return IPV4_OR_CIDR.test(trimmed) || IPV6_LITERAL.test(trimmed)
}

/** Verify `spec` against `capabilities`, refusing any unsupported isolation, guarantee, bind, tool, egress, or snapshot request by name. */
export function assertBackendSupports(
  capabilities: ContainerBackendCapabilities,
  spec: ContainerStartSpec,
): void {
  const tier = spec.isolation ?? capabilities.isolations[0]
  if (!tier || !capabilities.isolations.includes(tier)) {
    throw new ContainerBackendError(
      'unsupported_isolation',
      `Backend ${capabilities.engine} does not provide ${spec.isolation ?? 'requested'} isolation (supports: ${capabilities.isolations.join(', ')})`,
      spec.isolation,
      `Use one of the supported tiers (${capabilities.isolations.join(', ')}) or place this sandbox on a host that announces ${spec.isolation ?? 'that'} isolation.`,
    )
  }

  for (const guarantee of spec.requiredGuarantees ?? []) {
    if (capabilities.guarantees[guarantee] !== true) {
      throw new ContainerBackendError(
        'unsupported_guarantee',
        `Backend ${capabilities.engine} cannot enforce required guarantee ${guarantee}`,
        guarantee,
        `Remove ${guarantee} from require or target a Hermitbox node that announces ${guarantee}.`,
      )
    }
  }

  if (spec.localBinds?.length && !capabilities.localBinds) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Backend ${capabilities.engine} does not support host bind mounts`,
      'local-binds',
      'Copy or stream files into the sandbox workspace instead of binding local host paths.',
    )
  }

  for (const tool of spec.requiredTools ?? []) {
    if (!capabilities.tools.includes(tool)) {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Backend ${capabilities.engine} does not provide required tool ${tool}`,
        tool,
        `Run on a Hermitbox Linux host that provides ${tool} if this workload requires it.`,
      )
    }
  }

  if (spec.network === 'none' && capabilities.egress === 'none') {
    throw new ContainerBackendError(
      'unsupported_egress',
      `Backend ${capabilities.engine} cannot disable outbound network access`,
      'network:none',
    )
  }

  const hasEgressRules = Boolean(
    spec.egress?.allow !== undefined || spec.egress?.deny?.length,
  )
  if (hasEgressRules && capabilities.egress === 'none') {
    throw new ContainerBackendError(
      'unsupported_egress',
      `Backend ${capabilities.engine} does not enforce outbound egress policies`,
      'egress',
    )
  }
  if (hasEgressRules && capabilities.egress === 'hostname-proxy') {
    for (const rule of [
      ...(spec.egress?.allow ?? []),
      ...(spec.egress?.deny ?? []),
    ]) {
      if (isIpOrCidr(rule)) {
        throw new ContainerBackendError(
          'unsupported_egress',
          `Backend ${capabilities.engine} enforces egress by hostname proxy only and cannot match IP or CIDR rule ${rule}`,
          rule,
          'Replace IP/CIDR rules with hostnames or run on a Linux host with cgroup/bridge firewall support.',
        )
      }
    }
  }

  if (spec.snapshotId && capabilities.snapshots === 'none') {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Backend ${capabilities.engine} does not support snapshots`,
      'snapshots',
    )
  }
}
