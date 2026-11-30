// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Sandbox backend metadata derived from the node's Rust contract: concrete engine and rootless
 * flag, from a copy's observed heartbeat report or its node's tier features. Never guesses an
 * unannounced engine or privilege mode.
 */
import contract from '../../openapi/node-writes.openapi.json'
import type { Isolation } from './isolation.ts'
import type { BackendEngine, BackendView } from './wire.ts'

export type { BackendEngine, BackendView }
export const BACKEND_ENGINES = contract.components.schemas.BackendEngine
  .enum as [BackendEngine, ...BackendEngine[]]
const { engineFeaturePrefix, rootlessFeature, rootfulFeature } =
  contract['x-hermitbox-tiers']

/** The backend a node announces for `tier`, or undefined when engine or privilege mode is unannounced. */
export function tierBackend(
  features: readonly string[],
  tier: Isolation,
): BackendView | undefined {
  if (!features.includes(`tier-${tier}`)) return undefined
  const engine = BACKEND_ENGINES.find((name) =>
    features.includes(`tier-${tier}:${engineFeaturePrefix}${name}`),
  )
  if (!engine) return undefined
  const rootless = features.includes(`tier-${tier}:${rootlessFeature}`)
  const rootful = features.includes(`tier-${tier}:${rootfulFeature}`)
  if (rootless === rootful) return undefined
  return { engine, rootless }
}

/** Prefer the copy's observed backend report; fall back to the node's tier announcement before the first beat. */
export function workloadBackend(
  features: readonly string[],
  tier: Isolation,
  observed?: BackendView | null,
): BackendView | undefined {
  return observed ?? tierBackend(features, tier)
}
