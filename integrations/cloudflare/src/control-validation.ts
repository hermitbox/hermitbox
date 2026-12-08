// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Request validation helpers for the Cloudflare Containers control API.
 * Enforces explicit capability refusals for fields unsupported on Cloudflare
 * Containers (`mounts`, `services`, `egressAddresses`, `packages`, `user`,
 * `processes`, `template`, `storage`, `sparePorts`, `restart`, `autoDelete`,
 * `region`, resource overrides, and unsupported port modes).
 *
 * This module owns no HTTP routing or Durable Object persistence
 * (`control-http.ts`, `control-store.ts`).
 */

import {
  ContainerBackendError,
  type ContainerStartSpec,
} from 'hermitbox/backend'
import type { components } from '../../../sdk/typescript/src/generated/api.ts'

type MakeRequest = components['schemas']['MakeRequest']

export type ExtendedMakeRequest = MakeRequest & {
  name?: string
  metadata?: Record<string, unknown>
  autoDelete?: boolean
  localBinds?: ContainerStartSpec['localBinds']
}

export function assertSupportedMakeRequest(body: ExtendedMakeRequest): void {
  if (body.mounts?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Public S3 mounts require Cloudflare S3Gateway Worker configuration and are unavailable in plain create requests',
      'mounts',
    )
  }
  if (body.services?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Services (${body.services.join(', ')}) require stack templates and are unavailable on the Cloudflare container backend`,
      'services',
    )
  }
  if ((body as { egressAddresses?: unknown }).egressAddresses) {
    throw new ContainerBackendError(
      'unsupported_egress',
      'Cloudflare Containers filter egress by hostname proxy only and cannot enforce egressAddresses IP/CIDR rules',
      'egressAddresses',
    )
  }
  if (body.packages?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'packages apply only to agentOS wasm sandboxes, not Cloudflare containers',
      'packages',
    )
  }
  if (body.user !== undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Cloudflare Containers cannot override the PID 1 user at startup; set USER in the image Dockerfile or run on a Hermitbox Linux host',
      'user',
    )
  }
  if (body.processes?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Startup process supervision is unavailable on Cloudflare Containers; use entrypoint or box.spawn()/box.run()',
      'processes',
    )
  }
  if (body.template !== undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Stack template "${body.template}" preparation is unavailable on Cloudflare Containers; use a declared container image`,
      'template',
    )
  }
  if (body.storage !== undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Custom persistent storage volumes are unavailable on Cloudflare Containers; container disks are ephemeral with /data R2 snapshots',
      'storage',
    )
  }
  if (body.sparePorts !== undefined && body.sparePorts > 0) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Dynamic sparePorts allocation is unavailable on Cloudflare Containers; declare all exposed ports upfront in ports',
      'sparePorts',
    )
  }
  if (body.restart && body.restart.policy !== 'no') {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Automatic restart policy "${body.restart.policy}" is unavailable on Cloudflare Containers`,
      'restart',
    )
  }
  if (body.autoDelete === true) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'autoDelete is unavailable on Cloudflare Containers because inactivity puts containers to sleep rather than deleting control records',
      'autoDelete',
    )
  }
  if (body.region !== undefined && body.region !== 'default') {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Explicit region "${body.region}" placement is unavailable on Cloudflare Containers`,
      'region',
    )
  }
  if (body.resources?.pidsLimit != null) {
    throw new ContainerBackendError(
      'unsupported_resources',
      'Cloudflare Containers do not allow overriding per-sandbox pidsLimit',
      'pidsLimit',
    )
  }
  if (body.resources?.cpuReservationMillis != null) {
    throw new ContainerBackendError(
      'unsupported_resources',
      'Cloudflare Containers use fixed instance tiers and do not support cpuReservationMillis',
      'cpuReservationMillis',
    )
  }
  for (const port of body.ports ?? []) {
    if (port.protocol === 'udp') {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Cloudflare Containers do not support UDP port "${port.name}" (${port.port})`,
        'ports.protocol',
      )
    }
    if (port.tls === true || (port.front && port.front !== 'http')) {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Port "${port.name}" requests unsupported front/tls mode (${port.front ?? 'tls'}); Cloudflare Containers terminate HTTP(S) only`,
        'ports.front',
      )
    }
    if (port.alias) {
      throw new ContainerBackendError(
        'unsupported_capability',
        `Custom hostname alias "${port.alias}" on port "${port.name}" is unavailable on Cloudflare Containers`,
        'ports.alias',
      )
    }
  }
}
