// SPDX-License-Identifier: AGPL-3.0-only
/** Public isolation choices and the capability announced by a node running each backend. */
import nodeReads from '../../openapi/node-reads.openapi.json'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import codingImages from '../../templates/coding-agents/images.json'
import type { components } from './generated/node-reads.ts'

export const CPU_LIMIT_PROBLEM =
  nodeSchema['x-hermitbox-resources'].cpuLimitProblem
/** cpuMillis counts thousandths of a core; the vm tier sizes its guest in whole vCPUs (docs/guides/virtual-machines.md). */
export const VM_CPU_MILLIS = 1000
export const VM_CPU_PROBLEM = `must be a whole number of vCPUs on the vm tier: a positive multiple of ${VM_CPU_MILLIS}`
export type Isolation = components['schemas']['Isolation']
export const ISOLATIONS = nodeReads.components.schemas.Isolation.enum as [
  Isolation,
  ...Isolation[],
]
export type IsolationDefault = Isolation | readonly Isolation[]
export const DEFAULT_ISOLATION_ORDER: readonly Isolation[] = [
  'container',
  'vm',
  'gvisor',
  'process',
  'wasm',
]
/** Tiers that run an image through a container engine: containers, and gVisor's `runsc` in the same engine. */
export const engineTier = (tier: Isolation | undefined) =>
  (tier ?? 'container') === 'container' || tier === 'gvisor'
/** Tiers that start from an image. */
export const startsFromImage = (tier: Isolation | undefined) =>
  engineTier(tier) || tier === 'vm'
/**
 * The image a request naming none runs where only an image tier gives the deployment's required
 * guarantees: the pinned Debian image with Python, which the server preset's allowlist admits.
 */
export const DEFAULT_IMAGE = codingImages.python
export const isolationOrder = (preference: IsolationDefault) =>
  typeof preference === 'string' ? [preference] : preference
export function nodeIsolation(
  features: readonly string[],
): Isolation | undefined {
  return ISOLATIONS.find((tier) => features.includes(`default-tier-${tier}`))
}

export function nodeIsolations(
  features: readonly string[],
): readonly Isolation[] {
  return ISOLATIONS.filter((tier) => features.includes(`tier-${tier}`))
}

export function isIsolationDefault(value: unknown): value is IsolationDefault {
  return typeof value === 'string'
    ? ISOLATIONS.includes(value as Isolation)
    : Array.isArray(value) &&
        value.length > 0 &&
        value.every((tier) => ISOLATIONS.includes(tier))
}

/** Backend capabilities apply only to the chosen ready tier. Protocol features apply to the node. */
export function nodeFeature(
  features: readonly string[],
  feature: string,
  isolation = nodeIsolation(features),
): boolean {
  if (!nodeSchema['x-hermitbox-tiers'].scopedFeatures.includes(feature))
    return features.includes(feature)
  return (
    isolation !== undefined &&
    features.includes(`tier-${isolation}`) &&
    features.includes(`tier-${isolation}:${feature}`)
  )
}
