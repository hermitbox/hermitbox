// SPDX-License-Identifier: AGPL-3.0-only
/** Image backend selection is host configuration. The measured no-engine choice is documented
 * in docs/reference/tiers.md; workloads cannot change availability or enable a host engine. */
import { ISOLATIONS, type Isolation } from '../control/src/isolation.ts'

export const NO_ENGINE_DEFAULT: 'process' | 'wasm' = 'process'
type InstalledIsolation = Exclude<Isolation, 'vm' | 'gvisor'>
export const IMAGE_ISOLATIONS = ISOLATIONS.filter(
  (tier): tier is InstalledIsolation => tier !== 'vm' && tier !== 'gvisor',
)
export type ImageRuntime = 'auto' | InstalledIsolation

/** An image serves every available backend unless its host configuration selects one. */
export function imageRuntime(override?: string): ImageRuntime {
  if (override === undefined || override === 'auto') return 'auto'
  if (override === 'vm')
    throw new Error(
      'The managed VM tier requires auto mode on a host with VM support',
    )
  if (override === 'gvisor')
    throw new Error(
      'The gvisor tier is served beside containers when the engine has runsc; use auto',
    )
  const tier = IMAGE_ISOLATIONS.find((tier) => tier === override)
  if (!tier)
    throw new Error(
      'HERMITBOX_RUNTIME must be auto, container, process or wasm',
    )
  return tier
}
