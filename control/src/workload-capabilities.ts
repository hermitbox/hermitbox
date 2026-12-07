// SPDX-License-Identifier: AGPL-3.0-only
/** Required node features are checked before both spec writes and unchanged-spec wakes. */

import { StatusCodes } from 'http-status-codes'
import { z } from 'zod'
import contract from '../../openapi/node-writes.openapi.json'
import { guarantees as tierGuarantees } from './guarantees.ts'
import { nodeFeature, nodeIsolation, nodeIsolations } from './isolation.ts'
import { NodeRefused } from './node-client.ts'
import { RuntimeFull, type RuntimeSpec } from './runtime-model.ts'
import {
  TOOL_NETWORK_PROBLEM,
  toolFeature,
  toolFeatures,
} from './tool-capabilities.ts'

const processCpuCeiling = z
  .uint32()
  .min(contract['x-hermitbox-resources'].minCpuMillis)

export function workloadFeatures(spec: RuntimeSpec): string[] {
  if (spec.network === 'none' && spec.requiredTools?.length)
    throw new NodeRefused(
      StatusCodes.UNPROCESSABLE_ENTITY,
      'invalid_request',
      TOOL_NETWORK_PROBLEM,
      {
        field: 'requiredTools',
      },
    )
  return [
    ...toolFeatures(spec.requiredTools),
    ...(spec.resources.allowUnenforcedMemory != null
      ? [contract['x-hermitbox-resources'].unenforcedMemoryFeature]
      : []),
    ...(spec.workdir !== undefined || spec.user !== undefined
      ? ['workload-options']
      : []),
    ...(spec.egress !== undefined ? ['egress-hostnames'] : []),
    ...(spec.egressAddresses !== undefined ? ['egress-addresses'] : []),
    ...(spec.packages?.length ? ['wasm-packages'] : []),
    ...(spec.processes?.length
      ? [contract['x-hermitbox-processes'].feature]
      : []),
    ...(spec.processes?.some((process) => process.readyPort !== undefined)
      ? [contract['x-hermitbox-processes'].readyFeature]
      : []),
    ...(spec.network === 'none'
      ? [contract['x-hermitbox-network'].policyFeature]
      : []),
  ]
}

export function requireWorkloadFeatures(
  spec: RuntimeSpec,
  features: readonly string[],
): void {
  if (spec.isolation && !nodeIsolations(features).includes(spec.isolation))
    throw new RuntimeFull(
      'fleet',
      `Node does not serve the ${spec.isolation} tier`,
      [],
      spec.isolation,
    )
  const tier = spec.isolation ?? nodeIsolation(features)
  const offered = tierGuarantees(features, tier, {
    ownNetwork: tier === 'process' && spec.network === 'none',
  })
  const guarantees = spec.require?.filter((name) => !offered[name]) ?? []
  if (guarantees.length)
    throw new RuntimeFull(
      'fleet',
      `Node lacks required guarantees: ${guarantees.join(', ')}`,
      guarantees,
      spec.isolation,
    )
  if (
    (spec.isolation ?? nodeIsolation(features)) === 'process' &&
    spec.require?.includes('cpu-limit') &&
    !processCpuCeiling.safeParse(spec.resources.cpuMillis).success
  )
    throw new RuntimeFull(
      'fleet',
      'The process cpu-limit guarantee requires an enforceable CPU ceiling',
      ['cpu-limit'],
    )
  const missingTools =
    spec.requiredTools?.filter(
      (tool) => !nodeFeature(features, toolFeature(tool), spec.isolation),
    ) ?? []
  if (missingTools.length)
    throw new RuntimeFull(
      'fleet',
      `Node lacks required features: ${toolFeatures(missingTools).join(', ')}`,
      [],
      spec.isolation,
      missingTools,
    )
  const missing = workloadFeatures(spec).filter(
    (feature) => !nodeFeature(features, feature, spec.isolation),
  )
  if (missing.length)
    throw new NodeRefused(
      StatusCodes.CONFLICT,
      'unsupported',
      `Node lacks required features: ${missing.join(', ')}`,
      { missing },
    )
}
