// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Environment configuration for one control deployment; values are validated before listeners open. */

import { z } from 'zod'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import { validateArchiveKeyList } from './archive-keys.ts'
import { DEFAULT_AUDIT_DAYS } from './audit.ts'
import { AUTOSCALE_DEFAULTS } from './autoscale.ts'
import { DEFAULT_EDGE_PORT_RANGE } from './edge-addresses.ts'
import { GUARANTEES } from './guarantees.ts'
import { THRESHOLDS } from './health.ts'
import { DEFAULT_ISOLATION_ORDER, ISOLATIONS } from './isolation.ts'
import { splitAddress } from './node-client.ts'
import { DEFAULTS } from './placement.ts'
import {
  limitsSchema,
  projectDefaults,
  UNIT_DEFAULTS,
} from './project-model.ts'
import { keyRing } from './sealed-secrets.ts'
import { STORE_LEASE_DEFAULTS } from './store-lease.ts'
import { tracesEndpoint } from './trace-config.ts'

const number = (value: string | undefined, fallback: number) =>
  value === undefined ? fallback : Number(value)
const positive = z.number().int().positive()
const mapRegions = (text = ''): Record<string, string> =>
  text.startsWith('{')
    ? JSON.parse(text)
    : Object.fromEntries(
        text
          .split(',')
          .filter(Boolean)
          .map((pair) => {
            const [from, to] = pair.split(':')
            if (!from || !to)
              throw new Error(
                'HERMITBOX_REGION_MAP is source:destination pairs',
              )
            return [from, to]
          }),
      )
export const DEFAULT_REPO_IMAGE =
  'docker.io/alpine/git@sha256:ac6c828f15d82775d204d3d75112e1d34af8945da80ccf922713c9891ba68e7a'
const schema = z.object({
  repoImage: z.string().min(1).default(DEFAULT_REPO_IMAGE),
  defaultIsolation: z
    .preprocess(
      (value) =>
        typeof value === 'string' && value.includes(',')
          ? value.split(',').map((tier) => tier.trim())
          : value,
      z.union([z.enum(ISOLATIONS), z.array(z.enum(ISOLATIONS)).min(1)]),
    )
    .default([...DEFAULT_ISOLATION_ORDER]),
  require: z.array(z.enum(GUARANTEES)).default([]),
  tracesEndpoint: z.url({ protocol: /^https?$/ }).optional(),
  publicOrigin: z.url().optional(),
  managedApiTls: z.boolean(),
  siteUrl: z.string().optional(),
  database: z.string().min(1),
  deployment: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  caCert: z.string().includes('BEGIN CERTIFICATE'),
  caKey: z.string().includes('PRIVATE KEY'),
  caTrustBundle: z.string().includes('BEGIN CERTIFICATE').optional(),
  caOverlapUntil: z.date().optional(),
  operatorToken: z.string().min(32),
  storeLease: z.object({
    enabled: z.boolean(),
    seconds: positive,
    renewSeconds: positive,
  }),
  providerEnv: z.record(z.string(), z.string()),
  providerSealKey: z.string().min(32),
  secretKeys: z
    .array(z.object({ id: z.string().min(1), key: z.instanceof(Buffer) }))
    .min(1),
  archiveKeys: z.array(z.string().min(1)).default([]),
  archiveEncryption: z.enum(['auto', 'required']).default('auto'),
  webhookAllowHosts: z.array(z.string()).default([]),
  providerImages: z.array(z.string()),
  autoscale: z.object({
    enabled: z.boolean(),
    regions: z.record(z.string(), z.string()),
    memoryFloorMb: z.number().nonnegative(),
    idleSeconds: positive,
    minNodes: z.number().int().nonnegative(),
  }),
  bootstrapKey: z.string().min(32).optional(),
  nodeListen: z.string(),
  operatorListen: z.string(),
  apiListen: z.string(),
  project: z.string().min(1),
  projectDefaults: limitsSchema,
  unit: z.object({ memoryMb: positive, cpuMillis: positive }),
  edgeToken: z.string().min(32).optional(),
  edgePortRange: z
    .tuple([
      z.number().int().min(1024).max(65535),
      z.number().int().min(1024).max(65535),
    ])
    .refine(([a, b]) => b >= a),
  publicDomain: z.string().regex(/^[a-zA-Z0-9.-]+$/),
  endpointHosts: z.array(z.string().min(1)).min(1),
  joinUrl: z.url().startsWith('https://'),
  hermitboxdBin: z.string(),
  agentBin: z.string().optional(),
  regionMap: z.record(z.string(), z.string()),
  placement: z.object({
    policy: z.enum(['balanced', 'binpack', 'spread']),
    headroomMb: z.number().nonnegative(),
    memoryOvercommit: z.number().min(1),
    cpuOvercommit: z.number().positive(),
    cpuPressure: z.number().positive().max(1),
    diskOvercommit: z.number().positive(),
  }),
  cpuMillisPerGb: positive,
  heartbeatSeconds: positive.max(60),
  leaseSeconds: positive,
  suspectSeconds: positive,
  unavailableSeconds: positive,
  auditRetentionDays: positive.max(2147483647),
  certDays: positive.min(2).max(397),
  renewDays: positive,
  suspend: z.boolean(),
  upgrades: z.boolean(),
  s3: z.object({
    endpoint: z.url(),
    runtimeEndpoint: z.url().optional(),
    bucket: z.string().min(1),
    region: z.string(),
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
  }),
})
export type ControlConfig = z.infer<typeof schema>
function overlapDeadline(raw: string | undefined): Date | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed))
    throw new Error('HERMITBOX_CA_OVERLAP_UNTIL must be an RFC 3339 timestamp')
  return new Date(parsed)
}
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): ControlConfig {
  const nodeListen = env.HERMITBOX_NODE_LISTEN ?? '127.0.0.1:8443'
  const hosts = (env.HERMITBOX_ENDPOINT_HOSTS ?? '127.0.0.1,localhost')
    .split(',')
    .filter(Boolean)
  const config = schema.parse({
    database: env.DATABASE_URL,
    repoImage: env.HERMITBOX_REPO_IMAGE,
    webhookAllowHosts: (env.HERMITBOX_WEBHOOK_ALLOW_HOSTS ?? '')
      .split(',')
      .filter(Boolean),
    defaultIsolation: env.HERMITBOX_DEFAULT_ISOLATION,
    require: env.HERMITBOX_REQUIRE?.split(',')
      .map((name) => name.trim())
      .filter(Boolean),
    tracesEndpoint: tracesEndpoint(env),
    // Empty, as a platform's form can leave it, is unset.
    publicOrigin: env.HERMITBOX_PUBLIC_URL?.trim() || undefined,
    managedApiTls: env.HERMITBOX_MANAGED_API_TLS === '1',
    siteUrl: env.HERMITBOX_SITE_URL,
    deployment: env.HERMITBOX_DEPLOYMENT ?? 'hermitbox',
    caCert: env.HERMITBOX_CA_CERT?.replaceAll('\\n', '\n'),
    caKey: env.HERMITBOX_CA_KEY?.replaceAll('\\n', '\n'),
    caTrustBundle:
      env.HERMITBOX_CA_TRUST_BUNDLE?.trim().replaceAll('\\n', '\n') ||
      undefined,
    caOverlapUntil: overlapDeadline(env.HERMITBOX_CA_OVERLAP_UNTIL),
    operatorToken: env.HERMITBOX_OPERATOR_TOKEN,
    storeLease: {
      enabled: env.HERMITBOX_STORE_LEASE === 'on',
      seconds: number(
        env.HERMITBOX_STORE_LEASE_SECONDS,
        STORE_LEASE_DEFAULTS.seconds,
      ),
      renewSeconds: number(
        env.HERMITBOX_STORE_LEASE_RENEW_SECONDS,
        STORE_LEASE_DEFAULTS.renewSeconds,
      ),
    },
    providerEnv: Object.fromEntries(
      Object.entries(env).filter(
        ([k, v]) =>
          /^HERMITBOX_(HETZNER|BOAT|MANUAL)_/.test(k) && v !== undefined,
      ),
    ),
    providerSealKey:
      env.HERMITBOX_PROVIDER_SEAL_KEY ?? env.HERMITBOX_OPERATOR_TOKEN,
    secretKeys: keyRing(
      env.HERMITBOX_SECRET_KEYS,
      env.HERMITBOX_PROVIDER_SEAL_KEY ?? env.HERMITBOX_OPERATOR_TOKEN,
    ),
    archiveKeys: validateArchiveKeyList(env.HERMITBOX_ARCHIVE_KEYS),
    archiveEncryption: env.HERMITBOX_ARCHIVE_ENCRYPTION?.trim() || 'auto',
    providerImages: (env.HERMITBOX_PROVIDER_ALLOW_IMAGES ?? '')
      .split(',')
      .filter(Boolean),
    autoscale: {
      enabled: env.HERMITBOX_AUTOSCALE === 'on',
      regions: JSON.parse(env.HERMITBOX_AUTOSCALE_REGIONS ?? '{}'),
      memoryFloorMb: number(
        env.HERMITBOX_REGION_MEMORY_FLOOR_MB,
        AUTOSCALE_DEFAULTS.memoryFloorMb,
      ),
      idleSeconds: number(
        env.HERMITBOX_NODE_IDLE_SECONDS,
        AUTOSCALE_DEFAULTS.idleSeconds,
      ),
      minNodes: number(
        env.HERMITBOX_REGION_MIN_NODES,
        AUTOSCALE_DEFAULTS.minNodes,
      ),
    },
    bootstrapKey: env.HERMITBOX_BOOTSTRAP_API_KEY,
    nodeListen,
    operatorListen: env.HERMITBOX_OPERATOR_LISTEN ?? '127.0.0.1:8081',
    apiListen: env.HERMITBOX_API_LISTEN ?? '127.0.0.1:8082',
    project: env.HERMITBOX_PROJECT ?? 'default',
    projectDefaults: projectDefaults(env),
    unit: {
      memoryMb: number(env.HERMITBOX_UNIT_MEMORY_MB, UNIT_DEFAULTS.memoryMb),
      cpuMillis: number(env.HERMITBOX_UNIT_CPU_MILLIS, UNIT_DEFAULTS.cpuMillis),
    },
    publicDomain: env.HERMITBOX_PUBLIC_DOMAIN ?? 'localhost',
    edgeToken: env.HERMITBOX_EDGE_TOKEN,
    edgePortRange: env.HERMITBOX_EDGE_PORT_RANGE?.split('-').map(Number) ?? [
      ...DEFAULT_EDGE_PORT_RANGE,
    ],
    endpointHosts: hosts,
    joinUrl:
      env.HERMITBOX_JOIN_URL ??
      `https://${hosts[0]}:${splitAddress(nodeListen).port}`,
    hermitboxdBin: env.HERMITBOX_HERMITBOXD_BIN ?? '/usr/local/bin/hermitboxd',
    agentBin:
      env.HERMITBOX_AGENT_BIN ?? nodeSchema['x-hermitbox-agent'].defaultBinary,
    regionMap: mapRegions(env.HERMITBOX_REGION_MAP),
    placement: {
      policy: env.HERMITBOX_PLACEMENT ?? DEFAULTS.policy,
      headroomMb: number(env.HERMITBOX_HEADROOM_MB, DEFAULTS.headroomMb),
      memoryOvercommit: number(
        env.HERMITBOX_MEMORY_OVERCOMMIT,
        DEFAULTS.memoryOvercommit,
      ),
      cpuOvercommit: number(
        env.HERMITBOX_CPU_OVERCOMMIT,
        DEFAULTS.cpuOvercommit,
      ),
      cpuPressure: number(env.HERMITBOX_CPU_PRESSURE, DEFAULTS.cpuPressure),
      diskOvercommit: number(
        env.HERMITBOX_DISK_OVERCOMMIT,
        DEFAULTS.diskOvercommit,
      ),
    },
    cpuMillisPerGb: number(env.HERMITBOX_CPU_MILLIS_PER_GB, 250),
    heartbeatSeconds: number(env.HERMITBOX_HEARTBEAT_SECONDS, 5),
    leaseSeconds: number(env.HERMITBOX_LEASE_SECONDS, 120),
    suspectSeconds: number(
      env.HERMITBOX_SUSPECT_SECONDS,
      THRESHOLDS.suspectSeconds,
    ),
    unavailableSeconds: number(
      env.HERMITBOX_UNAVAILABLE_SECONDS,
      THRESHOLDS.unavailableSeconds,
    ),
    auditRetentionDays: number(
      env.HERMITBOX_AUDIT_RETENTION_DAYS,
      DEFAULT_AUDIT_DAYS,
    ),
    certDays: number(env.HERMITBOX_NODE_CERT_DAYS, 30),
    renewDays: number(env.HERMITBOX_RENEW_DAYS, 10),
    suspend: env.HERMITBOX_SUSPEND === 'on',
    upgrades: env.HERMITBOX_UPGRADES !== 'off',
    s3: {
      endpoint: env.S3_ENDPOINT,
      runtimeEndpoint: env.S3_RUNTIME_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION ?? 'auto',
      accessKeyId: env.S3_ACCESS_KEY,
      secretAccessKey: env.S3_SECRET_KEY,
    },
  })
  if (
    config.suspectSeconds <= 2 * config.heartbeatSeconds ||
    config.unavailableSeconds <= config.suspectSeconds ||
    config.leaseSeconds <= 3 * config.heartbeatSeconds ||
    config.renewDays >= config.certDays
  )
    throw new Error(
      'Heartbeat, health, lease or renewal intervals are inconsistent',
    )
  for (const name of ['nodeListen', 'operatorListen', 'apiListen'] as const) {
    const address = splitAddress(config[name])
    if (
      !address.host ||
      !Number.isInteger(address.port) ||
      address.port < 1 ||
      address.port > 65535
    )
      throw new Error(`${name} is host:port`)
  }
  if (
    config.archiveEncryption === 'required' &&
    config.archiveKeys.length === 0
  )
    throw new Error(
      'HERMITBOX_ARCHIVE_ENCRYPTION=required requires HERMITBOX_ARCHIVE_KEYS',
    )
  return config
}
