// SPDX-License-Identifier: AGPL-3.0-only
/** A control request uses the advertised capabilities of the tier that will serve it. */

import { expect, test } from 'bun:test'
import contract from '../../openapi/node-writes.openapi.json'
import { nodeFeature } from '../src/isolation.ts'
import type { RuntimeSpec } from '../src/runtime-model.ts'
import { WorkloadApi } from '../src/workload-api.ts'

const policy = contract['x-hermitbox-network'].policyFeature
const features = [
  'multi-tier',
  'tier-container',
  'tier-process',
  `tier-process:${policy}`,
]
const spec: RuntimeSpec = {
  image: '',
  env: {},
  secrets: {},
  resources: { memoryMb: 512 },
  storage: { mountPath: '/data', sizeGb: 1 },
  ports: [],
  stop: { signal: 'SIGTERM', timeoutSeconds: 5 },
  labels: {},
  network: 'none',
}

test('the scoped tier advertisement suffices without a companion marker', () => {
  expect(nodeFeature(features, policy, 'process')).toBe(true)
  expect(nodeFeature(features, policy, 'container')).toBe(false)
})

test('a plain capability cannot authorize a spec write for another tier', async () => {
  let calls = 0
  const api = new WorkloadApi({
    async call<T>(): Promise<T> {
      calls++
      return {} as T
    },
  })
  const node = {
    id: 'mixed',
    api_address: 'https://node.test',
    features: [...features, policy],
  }
  await expect(
    api.put(
      node,
      'container',
      { ...spec, image: 'alpine', isolation: 'container' },
      1,
    ),
  ).rejects.toThrow(policy)
  expect(calls).toBe(0)
  await api.put(node, 'process', { ...spec, isolation: 'process' }, 1)
  expect(calls).toBe(1)
})
