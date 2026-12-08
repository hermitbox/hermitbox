// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Capability declaration, instance sizing, image resolution, and egress policy
 * mapping for Cloudflare Containers (`wrangler@4.169.0` schema and
 * `@cloudflare/containers@0.3.7`). Never relaxes a requested guarantee or tier;
 * unsupported requests throw `ContainerBackendError` naming what is missing.
 *
 * This module does not call Workers bindings or Durable Objects directly.
 */

import {
  assertBackendSupports,
  type ContainerBackendCapabilities,
  ContainerBackendError,
  type ContainerEgressSpec,
  type ContainerResourcesSpec,
  type ContainerStartSpec,
  type Guarantee,
  isIpOrCidr,
} from 'hermitbox/backend'

export type CloudflareInstanceTypeName =
  | 'lite'
  | 'basic'
  | 'standard-1'
  | 'standard-2'
  | 'standard-3'
  | 'standard-4'

export type CloudflareInstanceProfile = {
  readonly name: CloudflareInstanceTypeName
  readonly vcpu: number
  readonly cpuMillis: number
  readonly memoryMb: number
  readonly diskMb: number
}

/**
 * Fixed instance sizes documented by Wrangler's ContainerApp JSON schema
 * (`wrangler@4.169.0/config-schema.json`, `definitions.ContainerApp.properties.instance_type`).
 */
export const CLOUDFLARE_INSTANCE_TYPES: readonly CloudflareInstanceProfile[] = [
  { name: 'lite', vcpu: 0.0625, cpuMillis: 62.5, memoryMb: 256, diskMb: 2048 },
  { name: 'basic', vcpu: 0.25, cpuMillis: 250, memoryMb: 1024, diskMb: 4096 },
  {
    name: 'standard-1',
    vcpu: 0.5,
    cpuMillis: 500,
    memoryMb: 4096,
    diskMb: 8192,
  },
  {
    name: 'standard-2',
    vcpu: 1,
    cpuMillis: 1000,
    memoryMb: 6144,
    diskMb: 12288,
  },
  {
    name: 'standard-3',
    vcpu: 2,
    cpuMillis: 2000,
    memoryMb: 8192,
    diskMb: 16384,
  },
  {
    name: 'standard-4',
    vcpu: 4,
    cpuMillis: 4000,
    memoryMb: 12288,
    diskMb: 20480,
  },
] as const

const UNIT_MEMORY_MB = 512
const UNIT_CPU_MILLIS = 250

/**
 * Built-in Cloudflare-managed base image for `durable_object` Containers
 * when no custom image or Dockerfile is declared (`Cloudflare Containers
 * Scheduling Policies`, checked 2026-12-03).
 */
export const CLOUDFLARE_MANAGED_IMAGE = 'cloudflare/debian-trixie'

export const CLOUDFLARE_CAPABILITIES: ContainerBackendCapabilities = {
  engine: 'cloudflare',
  rootless: true,
  isolations: ['container'],
  guarantees: {
    'memory-limit': true,
    'cpu-limit': true,
    'private-network': true,
    'private-pids': true,
    'host-firewall': true,
    'own-kernel': false,
    'memory-sleep': false,
    'separate-users': false,
    'browser-sandbox': false,
  },
  localBinds: false,
  arbitraryImages: false,
  tools: [],
  egress: 'hostname-proxy',
  snapshots: 'directory-backup',
  exec: true,
  pty: false,
  tcpPorts: true,
  inactivitySleep: true,
}

export function cloudflareGuaranteesFor(
  hostFirewall: boolean,
): Record<Guarantee, boolean> {
  return {
    ...CLOUDFLARE_CAPABILITIES.guarantees,
    'host-firewall': hostFirewall,
  }
}

export function selectCloudflareInstance(
  resources?: ContainerResourcesSpec,
  units?: number,
): CloudflareInstanceProfile {
  if (resources?.cpuWeight != null) {
    throw new ContainerBackendError(
      'unsupported_resources',
      'Cloudflare Containers use fixed instance tiers (lite through standard-4) and do not support relative cpuWeight',
      'cpuWeight',
      'Use resources.cpuMillis and resources.memoryMb instead of cpuWeight.',
    )
  }

  const wantedMemoryMb =
    resources?.memoryMb ??
    (units !== undefined ? units * UNIT_MEMORY_MB : undefined)
  const wantedCpuMillis =
    resources?.cpuMillis ??
    (units !== undefined ? units * UNIT_CPU_MILLIS : undefined)
  const wantedDiskMb = resources?.diskMb ?? undefined

  if (
    wantedMemoryMb === undefined &&
    wantedCpuMillis === undefined &&
    wantedDiskMb === undefined
  ) {
    return CLOUDFLARE_INSTANCE_TYPES[0]
  }

  const match = CLOUDFLARE_INSTANCE_TYPES.find(
    (profile) =>
      (wantedMemoryMb === undefined || profile.memoryMb >= wantedMemoryMb) &&
      (wantedCpuMillis === undefined || profile.cpuMillis >= wantedCpuMillis) &&
      (wantedDiskMb === undefined || profile.diskMb >= wantedDiskMb),
  )

  if (!match) {
    const largest =
      CLOUDFLARE_INSTANCE_TYPES[CLOUDFLARE_INSTANCE_TYPES.length - 1]
    throw new ContainerBackendError(
      'unsupported_resources',
      `Requested resources (${wantedCpuMillis ?? 0} cpuMillis, ${wantedMemoryMb ?? 0} MiB RAM, ${wantedDiskMb ?? 0} MB disk) exceed Cloudflare Containers maximum ${largest.name} (${largest.cpuMillis} cpuMillis, ${largest.memoryMb} MiB RAM, ${largest.diskMb} MB disk)`,
      'resources',
      'Lower resources to fit standard-4 or place on a Hermitbox Linux host with higher capacity.',
    )
  }

  return match
}

export function parseCloudflareInstanceType(
  raw?: string,
): CloudflareInstanceTypeName {
  const normalized = raw?.trim()
  if (!normalized) return 'lite'
  const match = CLOUDFLARE_INSTANCE_TYPES.find(
    (profile) => profile.name === normalized,
  )
  if (!match) {
    throw new ContainerBackendError(
      'unsupported_resources',
      `Unknown Cloudflare instance type "${raw}" (expected one of ${CLOUDFLARE_INSTANCE_TYPES.map((profile) => profile.name).join(', ')})`,
      'instanceType',
    )
  }
  return match.name
}

export function assertCloudflareInstanceFits(
  requested: CloudflareInstanceTypeName,
  configured: CloudflareInstanceTypeName,
): void {
  const reqProfile = CLOUDFLARE_INSTANCE_TYPES.find(
    (profile) => profile.name === requested,
  )
  const cfgProfile = CLOUDFLARE_INSTANCE_TYPES.find(
    (profile) => profile.name === configured,
  )
  if (!reqProfile || !cfgProfile) return
  if (
    cfgProfile.cpuMillis < reqProfile.cpuMillis ||
    cfgProfile.memoryMb < reqProfile.memoryMb ||
    cfgProfile.diskMb < reqProfile.diskMb
  ) {
    throw new ContainerBackendError(
      'unsupported_resources',
      `Requested resources require Cloudflare instance "${requested}" (${reqProfile.cpuMillis} cpuMillis, ${reqProfile.memoryMb} MiB RAM, ${reqProfile.diskMb} MB disk), exceeding this single-image deployment's configured "${configured}" instance (${cfgProfile.cpuMillis} cpuMillis, ${cfgProfile.memoryMb} MiB RAM, ${cfgProfile.diskMb} MB disk)`,
      'resources',
      `Raise instance_type in wrangler.toml (and HERMITBOX_INSTANCE_TYPE) to "${requested}" or deploy with multi-image containers.`,
    )
  }
}

export type ResolvedCloudflareImage = {
  imageKey: string
  imageRef: string
}

export function resolveCloudflareImage(
  requested: string | undefined,
  declaredImages: Readonly<Record<string, string>>,
  aliases: Readonly<Record<string, string>> = {},
): ResolvedCloudflareImage {
  const entries = Object.entries(declaredImages)
  if (entries.length === 0) {
    throw new ContainerBackendError(
      'unsupported_image',
      'No container images are declared on this Cloudflare Worker',
      undefined,
      'Configure container images in wrangler.toml and redeploy before starting containers.',
    )
  }

  if (!requested) {
    const preferred =
      declaredImages.default !== undefined
        ? (['default', declaredImages.default] as const)
        : declaredImages.sandbox !== undefined
          ? (['sandbox', declaredImages.sandbox] as const)
          : entries.length === 1
            ? entries[0]
            : undefined
    if (preferred) {
      return { imageKey: preferred[0], imageRef: preferred[1] }
    }
    throw new ContainerBackendError(
      'unsupported_image',
      `Image is required when multiple Cloudflare container images are declared (${entries.map(([key]) => key).join(', ')})`,
      'image',
      'Pass one of the declared image keys in the request.',
    )
  }

  const aliased = aliases[requested]
  if (aliased && declaredImages[aliased] !== undefined) {
    return { imageKey: aliased, imageRef: declaredImages[aliased] }
  }
  if (declaredImages[requested] !== undefined) {
    return { imageKey: requested, imageRef: declaredImages[requested] }
  }
  const byRef = entries.find(([, ref]) => ref === requested)
  if (byRef) {
    return { imageKey: byRef[0], imageRef: byRef[1] }
  }

  throw new ContainerBackendError(
    'unsupported_image',
    `Image "${requested}" is not pre-built into this Cloudflare Worker (available: ${entries.map(([key]) => key).join(', ')})`,
    requested,
    'Cloudflare Containers run images bound in wrangler.toml rather than arbitrary registry pulls; add an image mapping and redeploy, or run arbitrary images on a Hermitbox Linux host.',
  )
}

export type CloudflareEgressPolicy = {
  enableInternet: boolean
  allowedHosts?: string[]
  deniedHosts?: string[]
  interceptHttps: boolean
  hostFirewall: boolean
}

export function cloudflareEgressPolicy(
  network: ContainerStartSpec['network'],
  egress?: ContainerEgressSpec,
): CloudflareEgressPolicy {
  const allow = [...(egress?.allow ?? [])]
  const deny = [...(egress?.deny ?? [])]

  for (const rule of [...allow, ...deny]) {
    if (isIpOrCidr(rule)) {
      throw new ContainerBackendError(
        'unsupported_egress',
        `Cloudflare Containers enforce egress through ContainerProxy by hostname only and cannot enforce IP or CIDR rule "${rule}"`,
        rule,
        'Specify domain hostnames in egress allow/deny rules or run on a Hermitbox Linux node.',
      )
    }
  }

  if (network === 'none') {
    if (allow.length > 0) {
      throw new ContainerBackendError(
        'unsupported_egress',
        'network: "none" cannot be combined with egress.allow rules',
        'egress.allow',
      )
    }
    return {
      enableInternet: false,
      allowedHosts: [],
      deniedHosts: [],
      interceptHttps: false,
      hostFirewall: true,
    }
  }

  if (egress?.allow !== undefined) {
    return {
      enableInternet: false,
      allowedHosts: allow,
      deniedHosts: deny,
      interceptHttps: allow.length > 0,
      hostFirewall: true,
    }
  }

  if (deny.length > 0) {
    return {
      enableInternet: true,
      allowedHosts: undefined,
      deniedHosts: deny,
      interceptHttps: true,
      hostFirewall: true,
    }
  }

  return {
    enableInternet: true,
    allowedHosts: undefined,
    deniedHosts: undefined,
    interceptHttps: false,
    hostFirewall: false,
  }
}

export function validateCloudflareSpec(
  spec: ContainerStartSpec,
  declaredImages: Readonly<Record<string, string>>,
  aliases?: Readonly<Record<string, string>>,
  fixedInstanceType?: CloudflareInstanceTypeName,
) {
  const policy = cloudflareEgressPolicy(spec.network, spec.egress)
  assertBackendSupports(
    {
      ...CLOUDFLARE_CAPABILITIES,
      guarantees: cloudflareGuaranteesFor(policy.hostFirewall),
    },
    spec,
  )
  const instance = selectCloudflareInstance(spec.resources, spec.units)
  if (fixedInstanceType !== undefined) {
    assertCloudflareInstanceFits(instance.name, fixedInstanceType)
  }
  const image = resolveCloudflareImage(spec.image, declaredImages, aliases)
  if (spec.snapshotId && !spec.entrypoint?.length) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'Snapshot restoration on Cloudflare Containers requires an explicit entrypoint so the container waits for /data restoration before starting',
      'entrypoint',
      'Pass an explicit entrypoint (the Hermitbox SDK supplies one automatically) or run on a Hermitbox Linux host for pre-start snapshot mounts.',
    )
  }

  return { policy, instance, image }
}
