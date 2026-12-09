// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Public v1 schemas own validation and the generated API contract; node wire types stay independent. */
import { z } from 'zod'
import node from '../../openapi/node-reads.openapi.json'
import writes from '../../openapi/node-writes.openapi.json'
import { addressNetworkCheck } from './address-policy.ts'
import { BACKEND_ENGINES } from './backend.ts'
import { GUARANTEES } from './guarantees.ts'
import { ISOLATIONS } from './isolation.ts'
import { agentSchema } from './node-contract.ts'
import { REQUIRED_TOOLS, TOOL_NETWORK_PROBLEM } from './tool-capabilities.ts'
import type { WorkloadMetrics, WorkloadSpec } from './wire.ts'

const map = z.record(z.string(), z.string())
const nodeSchemas = node.components.schemas
export const sandboxMetricsSchema = z.fromJSONSchema(
  writes.components.schemas.WorkloadMetrics as Parameters<
    typeof z.fromJSONSchema
  >[0],
) as z.ZodType<WorkloadMetrics>
export const networkSchema = z.fromJSONSchema(
  nodeSchemas.NetworkMode as Parameters<typeof z.fromJSONSchema>[0],
) as z.ZodType<NonNullable<WorkloadSpec['network']>>
/** The network a sandbox has when its request named none: the node protocol's default. */
export const DEFAULT_NETWORK = nodeSchemas.WorkloadSpec.properties.network
  .default as NonNullable<WorkloadSpec['network']>
export const resources = z.fromJSONSchema(
  nodeSchemas.Resources as Parameters<typeof z.fromJSONSchema>[0],
) as z.ZodType<WorkloadSpec['resources']>
export const storage = z.fromJSONSchema(
  nodeSchemas.Storage as Parameters<typeof z.fromJSONSchema>[0],
) as z.ZodType<WorkloadSpec['storage']>
const addressRule = z.fromJSONSchema(
  nodeSchemas.AddressRule as Parameters<typeof z.fromJSONSchema>[0],
) as z.ZodType<
  NonNullable<NonNullable<WorkloadSpec['egressAddresses']>['allow']>[number]
>
export const port = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]*$/),
    port: z.number().int().min(1).max(65535),
    protocol: z.enum(['tcp', 'udp']).default('tcp'),
    audience: z.enum(['public', 'private']).default('private'),
    front: z.enum(['http', 'tls', 'port']).optional(),
    alias: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    tls: z.boolean().optional(),
  })
  .strict()
export const templatePreviewSchema = z
  .object({
    port: port.shape.port,
    check: z.array(z.string().min(1)).min(1),
  })
  .strict()
export const makeSchema = z
  .object({
    mounts: z.array(agentSchema('MountSpec')).min(1).max(16).optional(),
    image: z.string().min(1).optional(),
    packages: z
      .array(
        z
          .string()
          .regex(new RegExp(writes['x-hermitbox-wasm'].packageNamePattern)),
      )
      .max(writes['x-hermitbox-wasm'].maxPackages)
      .optional(),
    snapshot: z.string().optional(),
    template: z.string().optional(),
    services: z
      .array(z.enum(['postgres', 'redis']))
      .length(1)
      .optional(),
    entrypoint: z.array(z.string()).optional(),
    // Commands the sandbox keeps running beside its entrypoint, on every boot; the node
    // bounds them again and only tiers announcing processes take them.
    processes: z
      .array(
        z
          .object({
            name: z
              .string()
              .regex(/^[a-z0-9-]+$/)
              .max(writes['x-hermitbox-processes'].maxNameBytes),
            command: z
              .array(z.string().refine((v) => !v.includes('\0')))
              .min(1)
              .max(writes['x-hermitbox-processes'].maxCommandArguments),
            // The port it listens on, on 127.0.0.1: the entrypoint and the other processes
            // start once it does. Only tiers announcing process-ready take it.
            readyPort: z.number().int().min(1).max(65535).optional(),
          })
          .strict(),
      )
      .max(writes['x-hermitbox-processes'].maxProcesses)
      .refine((list) => new Set(list.map((p) => p.name)).size === list.length, {
        error: 'process names are unique',
      })
      .optional(),
    resources: resources.optional(),
    units: z.number().int().positive().safe().optional(),
    storage: storage.optional(),
    ports: z.array(port).default([]),
    sparePorts: z
      .number()
      .int()
      .nonnegative()
      .max(nodeSchemas.WorkloadSpec.properties.sparePorts.maximum)
      .optional(),
    network: networkSchema.default(DEFAULT_NETWORK),
    env: map.default({}),
    secrets: map.default({}),
    ttl: z.number().positive().optional(),
    idle: z.number().positive().optional(),
    isolation: z.enum(ISOLATIONS).optional(),
    require: z.array(z.enum(GUARANTEES)).max(GUARANTEES.length).optional(),
    requiredTools: z
      .array(z.enum(REQUIRED_TOOLS))
      .max(REQUIRED_TOOLS.length)
      .optional(),
    restart: z
      .object({
        policy: z.enum(
          nodeSchemas.RestartPolicy.oneOf.map((p) => p.const) as [
            'no',
            'on-failure',
          ],
        ),
        maxRetries: z.number().int().nonnegative(),
      })
      .optional(),
    labels: map.default({}),
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    workdir: z
      .string()
      .min(1)
      .max(4096)
      .refine((v) => v.startsWith('/') && !v.includes('\0'))
      .optional(),
    user: z
      .string()
      .regex(/^[0-9]+(?::[0-9]+)?$/)
      .optional(),
    autoDelete: z.boolean().optional(),
    egress: z
      .object({
        allow: z
          .array(
            z.string().regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
          )
          .max(128),
        deny: z
          .array(
            z.string().regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
          )
          .max(128)
          .default([]),
      })
      .strict()
      .optional(),
    // Prefixes and ports, deny before allow; the node checks each prefix and refuses what the
    // host keeps from every sandbox. Only tiers announcing egress-addresses take them.
    egressAddresses: z
      .object({
        allow: z.array(addressRule).max(64).default([]),
        deny: z.array(addressRule).max(64).default([]),
      })
      .strict()
      .optional(),
    start: z.boolean().default(true),
    region: z.string().default('default'),
  })
  .strict()
  .check(addressNetworkCheck)
  .refine((body) => body.network !== 'none' || !body.requiredTools?.length, {
    path: ['requiredTools'],
    error: TOOL_NETWORK_PROBLEM,
  })
export const execSchema = z
  .object({
    command: z.array(z.string()).min(1),
    timeout: z
      .number()
      .int()
      .positive()
      .default(nodeSchemas.ExecRequest.properties.timeoutSeconds.default),
    env: z
      .record(
        z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        z.string().refine((v) => !v.includes('\0')),
      )
      .default({}),
  })
  .strict()
export const snapshotSchema = z.object({
  id: z.string(),
  sizeBytes: z.number().optional(),
  at: z.string().optional(),
})
export const backendSchema = z.object({
  engine: z.enum(BACKEND_ENGINES),
  rootless: z.boolean(),
})
export const sandboxSchema = z.object({
  templatePreview: templatePreviewSchema.optional(),
  guarantees: z.record(z.enum(GUARANTEES), z.boolean()).optional(),
  backend: backendSchema.optional(),
  name: z.string().optional(),
  labels: map.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  workdir: z.string().optional(),
  user: z.string().optional(),
  idle: z.number().optional(),
  autoDelete: z.boolean().optional(),
  exit: z
    .object({
      code: z.number().int(),
      oomKilled: z.boolean(),
      at: z.string().nullable().optional(),
    })
    .optional(),
  isolation: z.enum(ISOLATIONS),
  network: networkSchema,
  files: z.boolean().optional(),
  agent: z.object({ url: z.string() }).optional(),
  id: z.string(),
  project: z.string(),
  units: z.number().int().positive().optional(),
  state: z.enum([
    'creating',
    'stopped',
    'starting',
    'running',
    'sleeping',
    'resting',
    'restoring',
    'failed',
  ]),
  node: z.string().nullable(),
  epoch: z.number().nullable(),
  endpoints: z.array(
    z.object({
      name: z.string(),
      host: z.string(),
      port: z.number(),
      hostname: z.string().optional(),
      publicPort: z.number().optional(),
      protocol: z.string().optional(),
    }),
  ),
  usage: z.unknown(),
  issues: z.array(z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string().nullable(),
})
export const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
})
export const execEvent = z.union([
  z.object({
    type: z.literal('stdout'),
    data: z.string(),
    truncated: z.boolean(),
  }),
  z.object({
    type: z.literal('stderr'),
    data: z.string(),
    truncated: z.boolean(),
  }),
  z.object({
    type: z.literal('exit'),
    code: z.number().nullable(),
    timedOut: z.boolean(),
    killed: z.boolean(),
    durationMs: z.number(),
  }),
  z.object({ type: z.literal('error'), error: errorSchema.shape.error }),
])
/** A template is a prepared image: mounts carry runtime credentials, so a caller passes them
 * when creating a sandbox and a template's stored spec never holds them. */
const templateMounts =
  'Mounts are passed when a sandbox is created, never kept in a template'
export const templateSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    spec: makeSchema,
  })
  .superRefine((t, ctx) => {
    if (t.spec.mounts !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['spec', 'mounts'],
        message: templateMounts,
      })
  })
export const SLEEP_TIERS = ['suspended', 'stopped'] as const
export const WAKE_TIERS = ['resumed', 'booted', 'restored'] as const
export const WAKE_SOURCES = ['request', 'edge'] as const
export type SleepTier = (typeof SLEEP_TIERS)[number]
export type WakeTier = (typeof WAKE_TIERS)[number]
export type WakeSource = (typeof WAKE_SOURCES)[number]
export const sandboxWokenDataSchema = z.object({
  source: z.enum(WAKE_SOURCES),
  tier: z.enum(WAKE_TIERS),
  durationMs: z.number().int().nonnegative(),
})
export type Make = z.infer<typeof makeSchema>
export type Exec = z.infer<typeof execSchema>
export type PublicPort = z.infer<typeof port>
