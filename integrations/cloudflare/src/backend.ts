// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Implements `ContainerBackend` over a Cloudflare Durable Object Container host:
 * validates isolation/capabilities/resources/egress/images before starting,
 * tracks container generation for fencing on `signal`, `sleep`, `wake`, and
 * `destroy`, and maps inactivity sleep and directory-backup snapshots.
 *
 * This module defines the portable backend logic and runtime interface; Worker
 * bindings (`Container`, `DirectoryBackup`, R2, and DO SQLite) live in `../worker/`.
 */

import {
  type ContainerBackend,
  ContainerBackendError,
  type ContainerEndpoint,
  type ContainerExecRequest,
  type ContainerExecResult,
  type ContainerHandle,
  type ContainerInspection,
  type ContainerLogsOptions,
  type ContainerSignal,
  type ContainerSnapshotRecord,
  type ContainerStartSpec,
} from 'hermitbox/backend'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  CLOUDFLARE_CAPABILITIES,
  type CloudflareEgressPolicy,
  type CloudflareInstanceTypeName,
  cloudflareGuaranteesFor,
  validateCloudflareSpec,
} from './capabilities.ts'

export type CloudflareContainerBootConfig = {
  image: string
  imageKey: string
  instanceType: CloudflareInstanceTypeName
  entrypoint?: string[]
  env?: Record<string, string>
  secrets?: Record<string, string>
  workdir?: string
  ports?: number[]
  publicPorts?: number[]
  egress: CloudflareEgressPolicy
  idleSeconds?: number
  snapshotId?: string
  labels?: Record<string, string>
}

export type CloudflareInstanceRuntime = {
  readRecord(): Promise<ContainerInspection | null>
  startWithGeneration(
    generation: number,
    config: CloudflareContainerBootConfig,
  ): Promise<ContainerInspection>
  endpoint(port: number): Promise<ContainerEndpoint>
  waitForPorts(
    ports: readonly number[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void>
  signal(signal: ContainerSignal, generation?: number): Promise<void>
  sleep(generation?: number): Promise<void>
  wake(generation?: number): Promise<ContainerInspection>
  destroy(generation?: number): Promise<void>
  exec(request: ContainerExecRequest): Promise<ContainerExecResult>
  logs?(options?: ContainerLogsOptions): Promise<string>
  setInactivityTimeout(idleSeconds: number): Promise<void>
  updateEgress?(
    egress: CloudflareEgressPolicy,
    generation?: number,
  ): Promise<void>
  snapshot?(id: string): Promise<ContainerSnapshotRecord>
  restore?(id: string, snapshotId: string, generation?: number): Promise<void>
}

export type CloudflareContainerHost = {
  declaredImages():
    | Promise<Readonly<Record<string, string>>>
    | Readonly<Record<string, string>>
  imageAliases?: Readonly<Record<string, string>>
  configuredInstanceType?():
    | Promise<CloudflareInstanceTypeName | undefined>
    | CloudflareInstanceTypeName
    | undefined
  instance(id: string): CloudflareInstanceRuntime
  deleteSnapshot?(snapshotId: string): Promise<boolean>
}

const BACKEND_ERROR_NAME = new ContainerBackendError('backend_failed', '').name

/**
 * The `ContainerBackendError` a Durable Object threw, as its RPC delivers it:
 * workerd keeps an error's name and own properties across RPC
 * (`enhanced_error_serialization`) but not its class. Anything else is
 * answered unchanged.
 */
export function backendErrorFromRpc(error: unknown): unknown {
  if (error instanceof ContainerBackendError) return error
  if (!(error instanceof Error) || error.name !== BACKEND_ERROR_NAME) {
    return error
  }
  const { code, missing, remediation } = error as Partial<ContainerBackendError>
  if (typeof code !== 'string') return error
  return new ContainerBackendError(code, error.message, missing, remediation)
}

/** `runtime` with each call's RPC error turned back into its backend error. */
export function withBackendErrors(
  runtime: CloudflareInstanceRuntime,
): CloudflareInstanceRuntime {
  return Object.fromEntries(
    Object.entries(runtime).map(([name, call]) => [
      name,
      async (...args: unknown[]) => {
        try {
          return await (call as (...a: unknown[]) => Promise<unknown>)(...args)
        } catch (error) {
          throw backendErrorFromRpc(error)
        }
      },
    ]),
  ) as CloudflareInstanceRuntime
}

const DEFAULT_WAIT_MS = 30 * SDK_DEFAULTS.secondMs

export class CloudflareContainerBackend implements ContainerBackend {
  readonly capabilities = CLOUDFLARE_CAPABILITIES

  constructor(private readonly host: CloudflareContainerHost) {}

  validate(spec: ContainerStartSpec): void {
    const declared = this.host.declaredImages()
    const fixedInstance = this.host.configuredInstanceType?.()
    if (declared instanceof Promise || fixedInstance instanceof Promise) {
      throw new ContainerBackendError(
        'backend_failed',
        'Use validateAsync when declaredImages resolves asynchronously',
      )
    }
    validateCloudflareSpec(
      spec,
      declared,
      this.host.imageAliases,
      fixedInstance,
    )
  }

  async validateAsync(spec: ContainerStartSpec) {
    const [declared, fixedInstance] = await Promise.all([
      this.host.declaredImages(),
      this.host.configuredInstanceType?.(),
    ])
    return validateCloudflareSpec(
      spec,
      declared,
      this.host.imageAliases,
      fixedInstance,
    )
  }

  async start(spec: ContainerStartSpec): Promise<ContainerHandle> {
    const { policy, instance, image } = await this.validateAsync(spec)
    const runtime = this.host.instance(spec.id)
    const existing = await runtime.readRecord()
    if (existing && existing.generation > spec.generation) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Sandbox ${spec.id} generation ${spec.generation} was fenced by generation ${existing.generation}`,
        String(spec.generation),
      )
    }

    const portNumbers = (spec.ports ?? []).map((entry) => entry.port)
    const publicPortNumbers = (spec.ports ?? [])
      .filter((entry) => entry.audience === 'public')
      .map((entry) => entry.port)
    const bootConfig: CloudflareContainerBootConfig = {
      image: image.imageRef || spec.image || 'default',
      imageKey: image.imageKey,
      instanceType: instance.name,
      entrypoint: spec.entrypoint ? [...spec.entrypoint] : undefined,
      env: spec.env ? { ...spec.env } : undefined,
      secrets: spec.secrets ? { ...spec.secrets } : undefined,
      workdir: spec.workdir,
      ports: portNumbers,
      publicPorts: publicPortNumbers,
      egress: policy,
      idleSeconds: spec.idleSeconds,
      snapshotId: spec.snapshotId,
      labels: spec.labels ? { ...spec.labels } : undefined,
    }

    const inspection = await runtime.startWithGeneration(
      spec.generation,
      bootConfig,
    )
    try {
      if (spec.snapshotId) {
        if (!runtime.restore) {
          throw new ContainerBackendError(
            'unsupported_capability',
            'Container host does not support snapshot restoration',
            'snapshots',
          )
        }
        await runtime.restore(spec.id, spec.snapshotId, spec.generation)
      }
      if (portNumbers.length > 0) {
        await runtime.waitForPorts(portNumbers, { timeoutMs: DEFAULT_WAIT_MS })
      }

      const endpoints = await this.endpointsFor(runtime, portNumbers)
      return {
        ...inspection,
        guarantees: cloudflareGuaranteesFor(policy.hostFirewall),
        endpoints,
      }
    } catch (error) {
      try {
        if (!existing) {
          await runtime.destroy(spec.generation)
        } else {
          await runtime.signal('SIGTERM', spec.generation)
        }
      } catch {
        // Preserve the original startup failure when rollback fails.
      }
      throw error
    }
  }

  async inspect(id: string): Promise<ContainerInspection | null> {
    return this.host.instance(id).readRecord()
  }

  async address(id: string, port: number): Promise<ContainerEndpoint> {
    const record = await this.inspect(id)
    if (!record) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} not found`,
        id,
      )
    }
    return this.host.instance(id).endpoint(port)
  }

  async wait(
    id: string,
    options?: {
      ports?: readonly number[]
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<void> {
    const record = await this.inspect(id)
    if (!record) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} not found`,
        id,
      )
    }
    await this.host.instance(id).waitForPorts(options?.ports ?? [], options)
  }

  async signal(
    id: string,
    sig: ContainerSignal,
    generation?: number,
  ): Promise<void> {
    await this.requireGeneration(id, generation)
    await this.host.instance(id).signal(sig, generation)
  }

  async sleep(id: string, generation?: number): Promise<void> {
    await this.requireGeneration(id, generation)
    await this.host.instance(id).sleep(generation)
  }

  async wake(id: string, generation?: number): Promise<ContainerHandle> {
    await this.requireGeneration(id, generation)
    const runtime = this.host.instance(id)
    const inspection = await runtime.wake(generation)
    return {
      ...inspection,
      endpoints: {},
    }
  }

  async destroy(id: string, generation?: number): Promise<void> {
    const existing = await this.inspect(id)
    if (!existing) return
    if (generation !== undefined && existing.generation !== generation) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Sandbox ${id} generation ${generation} was fenced by generation ${existing.generation}`,
        String(generation),
      )
    }
    await this.host.instance(id).destroy(generation)
  }

  async exec(
    id: string,
    request: ContainerExecRequest,
  ): Promise<ContainerExecResult> {
    const record = await this.inspect(id)
    if (!record) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} not found`,
        id,
      )
    }
    if (record.state !== 'running') {
      throw new ContainerBackendError(
        'not_running',
        `Sandbox ${id} is ${record.state}, not running`,
      )
    }
    return this.host.instance(id).exec(request)
  }

  async logs(id: string, options?: ContainerLogsOptions): Promise<string> {
    const record = await this.inspect(id)
    if (!record) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} not found`,
        id,
      )
    }
    const runtime = this.host.instance(id)
    if (!runtime.logs) {
      throw new ContainerBackendError(
        'unsupported_capability',
        'Cloudflare Containers do not expose programmatic container entrypoint log retrieval to Workers',
        'logs',
        'Inspect container logs via Cloudflare Workers Logs / wrangler tail, stream process output through box.run()/box.spawn(), or run on a Hermitbox Linux host.',
      )
    }
    return runtime.logs(options)
  }

  async setInactivityTimeout(id: string, idleSeconds: number): Promise<void> {
    const record = await this.inspect(id)
    if (!record) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} not found`,
        id,
      )
    }
    await this.host.instance(id).setInactivityTimeout(idleSeconds)
  }

  async updateEgress(
    id: string,
    egress: CloudflareEgressPolicy,
    generation?: number,
  ): Promise<void> {
    await this.requireGeneration(id, generation)
    await this.host.instance(id).updateEgress?.(egress, generation)
  }

  async snapshot(id: string): Promise<ContainerSnapshotRecord> {
    const runtime = this.host.instance(id)
    if (!runtime.snapshot) {
      throw new ContainerBackendError(
        'unsupported_capability',
        'Container host does not provide directory backup snapshots',
        'snapshots',
      )
    }
    return runtime.snapshot(id)
  }

  async restore(
    id: string,
    snapshotId: string,
    generation?: number,
  ): Promise<void> {
    await this.requireGeneration(id, generation)
    const runtime = this.host.instance(id)
    if (!runtime.restore) {
      throw new ContainerBackendError(
        'unsupported_capability',
        'Container host does not provide snapshot restore',
        'snapshots',
      )
    }
    await runtime.restore(id, snapshotId, generation)
  }

  async deleteSnapshot(snapshotId: string): Promise<boolean> {
    if (!this.host.deleteSnapshot) return false
    return this.host.deleteSnapshot(snapshotId)
  }

  private async requireGeneration(
    id: string,
    generation?: number,
  ): Promise<ContainerInspection> {
    const existing = await this.inspect(id)
    if (!existing) {
      throw new ContainerBackendError(
        'not_found',
        `Sandbox ${id} not found`,
        id,
      )
    }
    if (generation !== undefined && existing.generation !== generation) {
      throw new ContainerBackendError(
        'generation_fenced',
        `Sandbox ${id} generation ${generation} was fenced by generation ${existing.generation}`,
        String(generation),
      )
    }
    return existing
  }

  private async endpointsFor(
    runtime: CloudflareInstanceRuntime,
    ports: readonly number[],
  ): Promise<Record<number, ContainerEndpoint>> {
    const map: Record<number, ContainerEndpoint> = {}
    for (const port of ports) {
      map[port] = await runtime.endpoint(port)
    }
    return map
  }
}
