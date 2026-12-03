// SPDX-License-Identifier: AGPL-3.0-only
/** Guarantee names come from the node's Rust contract. Unannounced enforcement is always false. */
import contract from '../../openapi/node-writes.openapi.json'
import type { components } from './generated/node-writes.ts'
import { engineTier, type Isolation, nodeIsolation } from './isolation.ts'

export type Guarantee = components['schemas']['Guarantee']
export const GUARANTEES = contract.components.schemas.Guarantee.enum as [
  Guarantee,
  ...Guarantee[],
]
export function guarantees(
  features: readonly string[],
  tier: Isolation | undefined = nodeIsolation(features),
): Record<Guarantee, boolean> {
  return Object.fromEntries(
    GUARANTEES.map((name) => [
      name,
      tier !== undefined &&
        features.includes(`tier-${tier}`) &&
        features.includes(`tier-${tier}:${name}`),
    ]),
  ) as Record<Guarantee, boolean>
}

/**
 * The guarantees a node's tier gives one sandbox. A process node announces no private network for
 * the tier: each copy reports its own, and the node starts one with network none in a network
 * namespace of its own wherever it gives process sandboxes their own namespaces (which its private
 * PIDs announce). Placement and the node-feature check both read this, so they can't disagree.
 */
export function sandboxGuarantees(
  features: readonly string[],
  tier: Isolation | undefined,
  network: string | undefined,
): Record<Guarantee, boolean> {
  const resolved = tier ?? nodeIsolation(features)
  const offered = guarantees(features, resolved)
  if (resolved === 'process' && network === 'none' && offered['private-pids'])
    offered['private-network'] = true
  return offered
}

/** Placement capabilities are not evidence that an older copy was configured with limits. */
export function workloadGuarantees(
  features: readonly string[],
  tier: Isolation,
  observed?: Partial<Record<Guarantee, boolean>> | null,
): Record<Guarantee, boolean> {
  const result = guarantees(features, tier)
  if (
    engineTier(tier) &&
    features.includes(
      contract['x-hermitbox-resources'].observedGuaranteesFeature,
    )
  ) {
    for (const name of ['memory-limit', 'cpu-limit'] as const)
      result[name] &&= observed?.[name] === true
  }
  if (
    ['container', 'process'].includes(tier) &&
    features.includes(
      contract['x-hermitbox-resources'].nativeBrowserPolicyFeature,
    )
  ) {
    result['browser-sandbox'] &&= observed?.['browser-sandbox'] === true
  }
  // A namespaced process node reports each copy's own namespaces: an older copy may predate them,
  // and only a copy started with network none has a network of its own.
  const pids: Guarantee = 'private-pids'
  if (tier === 'process' && features.includes(`tier-${tier}:${pids}`)) {
    result['private-pids'] &&= observed?.['private-pids'] === true
    result['private-network'] = observed?.['private-network'] === true
  }
  // A process copy reports the limits and firewall actually attached to it.
  if (tier === 'process') {
    for (const name of ['memory-limit', 'cpu-limit', 'host-firewall'] as const)
      result[name] &&= observed?.[name] === true
  }
  return result
}
