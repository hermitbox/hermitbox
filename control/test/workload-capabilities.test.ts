// SPDX-License-Identifier: AGPL-3.0-only
/** An unsupported policy is refused before any node write, including after feature loss. */
import { expect, test } from 'bun:test'
import contract from '../../openapi/node-writes.openapi.json'
import { makeSchema } from '../src/api-schemas.ts'
import type { RuntimeSpec } from '../src/runtime-model.ts'
import { WorkloadApi } from '../src/workload-api.ts'

const spec: RuntimeSpec = {
  image: 'alpine:3.22',
  env: {},
  secrets: {},
  resources: { memoryMb: 512 },
  storage: { mountPath: '/data', sizeGb: 1 },
  ports: [],
  stop: { signal: 'SIGTERM', timeoutSeconds: 5 },
  labels: {},
}

test('policy fields cannot disappear on a node lacking their feature', async () => {
  let calls = 0
  const api = new WorkloadApi({
    async call<T>(): Promise<T> {
      calls++
      return {} as T
    },
  })
  const node = {
    id: 'node',
    api_address: 'https://node.test',
    features: [] as string[],
  }
  const policies: [Partial<RuntimeSpec>, string][] = [
    [{ workdir: '/data' }, 'workload-options'],
    [{ user: '65532' }, 'workload-options'],
    [{ egress: { allow: ['example.com'] } }, 'egress-hostnames'],
    [{ network: 'none' as const }, 'network-policy'],
    [{ packages: ['python'] }, 'wasm-packages'],
    [
      { requiredTools: ['desktop'] },
      contract['x-hermitbox-native-tools'].desktopFeature,
    ],
    [
      { requiredTools: ['ssh'] },
      contract['x-hermitbox-native-tools'].sshFeature,
    ],
    [
      { resources: { memoryMb: 256, allowUnenforcedMemory: true } },
      contract['x-hermitbox-resources'].unenforcedMemoryFeature,
    ],
  ]
  for (const [field, feature] of policies) {
    const before = calls
    await expect(
      api.put(node, 'box', { ...spec, ...field }, 1),
    ).rejects.toThrow(feature)
    expect(calls).toBe(before)
    const advertised = contract['x-hermitbox-tiers'].scopedFeatures.includes(
      feature,
    )
      ? `tier-container:${feature}`
      : feature
    await api.put(
      {
        ...node,
        features: ['default-tier-container', 'tier-container', advertised],
      },
      'box',
      { ...spec, ...field },
      1,
    )
    expect(calls).toBe(before + 1)
  }
  await api.put(node, 'box', spec, 1)
  await api.put(node, 'box', { ...spec, network: 'internet' }, 1)
})

test('tier selection reaches only announcing nodes and cannot inherit another tier guarantees', async () => {
  const bodies: Record<string, unknown>[] = []
  const api = new WorkloadApi({
    async call<T>(...args: unknown[]): Promise<T> {
      bodies.push((args[3] as { body: Record<string, unknown> }).body)
      return {} as T
    },
  })
  const node = {
    id: 'node',
    api_address: 'https://node.test',
    features: [] as string[],
  }
  await expect(
    api.put(node, 'box', { ...spec, isolation: 'container' }, 1),
  ).rejects.toThrow('container')
  expect(bodies).toHaveLength(0)
  await api.put(
    { ...node, features: ['default-tier-process', 'tier-process'] },
    'box',
    { ...spec, isolation: 'process', image: '' },
    1,
  )
  expect(bodies[0]?.isolation).toBe('process')
  const features = [
    'tier-container',
    'tier-process',
    'tier-process:cpu-limit',
    'tier-container:cpu-limit',
  ]
  await api.put(
    { ...node, features },
    'box',
    { ...spec, isolation: 'process', image: '' },
    1,
  )
  expect(bodies[1]?.isolation).toBe('process')
  await expect(
    api.put(
      { ...node, features },
      'box',
      {
        ...spec,
        isolation: 'process',
        image: '',
        require: ['cpu-limit'],
      },
      1,
    ),
  ).rejects.toThrow('cpu-limit')
  expect(bodies).toHaveLength(2)
})

test('memory acceptance is feature gated for both booleans and null remains absent on legacy nodes', async () => {
  const bodies: Array<{ resources: Record<string, unknown> }> = []
  const api = new WorkloadApi({
    async call<T>(...args: unknown[]): Promise<T> {
      bodies.push(
        (args[3] as { body: { resources: Record<string, unknown> } }).body,
      )
      return {} as T
    },
  })
  const node = {
    id: 'node',
    api_address: 'https://node.test',
    features: [] as string[],
  }
  const feature = contract['x-hermitbox-resources'].unenforcedMemoryFeature
  for (const acceptance of [false, true]) {
    const request = {
      ...spec,
      resources: { ...spec.resources, allowUnenforcedMemory: acceptance },
    }
    const before = bodies.length
    await expect(api.put(node, 'box', request, 1)).rejects.toThrow(feature)
    expect(bodies).toHaveLength(before)
    await api.put({ ...node, features: [feature] }, 'box', request, 1)
    expect(bodies.at(-1)?.resources.allowUnenforcedMemory).toBe(acceptance)
  }
  await api.put(
    node,
    'box',
    { ...spec, resources: { ...spec.resources, allowUnenforcedMemory: null } },
    1,
  )
  expect(bodies.at(-1)?.resources).not.toHaveProperty('allowUnenforcedMemory')
})

test('scoped network policy is serialized for its tier and refused before an unchanged-spec wake elsewhere', async () => {
  const bodies: Record<string, unknown>[] = []
  const api = new WorkloadApi({
    async call<T>(...args: unknown[]): Promise<T> {
      bodies.push((args[3] as { body: Record<string, unknown> }).body)
      return {} as T
    },
  })
  const feature = contract['x-hermitbox-network'].policyFeature
  const features = ['tier-container', 'tier-process', `tier-process:${feature}`]
  const node = { id: 'node', api_address: 'https://node.test', features }
  const process = {
    ...spec,
    image: '',
    isolation: 'process' as const,
    network: 'none' as const,
  }
  await api.put(node, 'process', process, 1)
  expect(bodies[0]?.network).toBe('none')
  await expect(
    api.put(
      node,
      'container',
      { ...spec, isolation: 'container', network: 'none' },
      1,
    ),
  ).rejects.toThrow(feature)
  await expect(
    api.put(
      {
        ...node,
        features: features.filter(
          (value) => !value.startsWith('tier-process:'),
        ),
      },
      'process',
      process,
      1,
      { wake: true },
    ),
  ).rejects.toThrow(feature)
  expect(bodies).toHaveLength(1)
})

test('native tool requirements stay in control and refuse feature loss before an unchanged wake', async () => {
  const bodies: Record<string, unknown>[] = []
  const api = new WorkloadApi({
    async call<T>(...args: unknown[]): Promise<T> {
      bodies.push((args[3] as { body: Record<string, unknown> }).body)
      return {} as T
    },
  })
  const tools = contract['x-hermitbox-native-tools']
  const features = [
    'tier-process',
    'tier-container',
    ...[tools.desktopFeature, tools.sshFeature].map(
      (feature) => `tier-process:${feature}`,
    ),
  ]
  const node = { id: 'node', api_address: 'https://node.test', features }
  const request: RuntimeSpec = {
    ...spec,
    image: '',
    isolation: 'process',
    requiredTools: ['desktop', 'ssh'],
  }
  await api.put(node, 'native', request, 1)
  expect(bodies[0]).not.toHaveProperty('requiredTools')
  await expect(
    api.put(
      {
        ...node,
        features: features.filter(
          (feature) => feature !== `tier-process:${tools.sshFeature}`,
        ),
      },
      'native',
      request,
      1,
      { wake: true },
    ),
  ).rejects.toThrow(tools.sshFeature)
  await expect(
    api.put(node, 'container', { ...request, isolation: 'container' }, 1),
  ).rejects.toThrow(tools.desktopFeature)
  await expect(
    api.put(node, 'native', { ...request, network: 'none' }, 1),
  ).rejects.toThrow('network-none')
  expect(bodies).toHaveLength(1)
})

test('tool requirements reject unknown names and network-none before placement', () => {
  expect(
    makeSchema.parse({
      isolation: 'process',
      requiredTools: ['desktop', 'ssh'],
    }),
  ).toHaveProperty('requiredTools', ['desktop', 'ssh'])
  expect(() => makeSchema.parse({ requiredTools: ['unannounced'] })).toThrow()
  expect(() =>
    makeSchema.parse({ network: 'none', requiredTools: ['ssh'] }),
  ).toThrow('network-none')
})

test('VM specs are never sent before the matching tier announcement', async () => {
  const bodies: Record<string, unknown>[] = []
  const api = new WorkloadApi({
    async call<T>(...args: unknown[]): Promise<T> {
      bodies.push((args[3] as { body: Record<string, unknown> }).body)
      return {} as T
    },
  })
  const node = {
    id: 'node',
    api_address: 'https://node.test',
    features: [] as string[],
  }
  for (const features of [
    [],
    ['tier-container', 'tier-process', 'tier-wasm'],
  ]) {
    await expect(
      api.put({ ...node, features }, 'box', { ...spec, isolation: 'vm' }, 1),
    ).rejects.toThrow('vm')
    expect(bodies).toHaveLength(0)
  }
  await api.put(
    { ...node, features: ['tier-vm'] },
    'box',
    { ...spec, isolation: 'vm' },
    1,
  )
  expect(bodies).toHaveLength(1)
  expect(bodies[0]?.isolation).toBe('vm')
  expect(bodies[0]?.image).toBe(spec.image)
})

test('scoped hostname egress reaches the announcing vm tier and is refused for another tier', async () => {
  const bodies: Record<string, unknown>[] = []
  const api = new WorkloadApi({
    async call<T>(...args: unknown[]): Promise<T> {
      bodies.push((args[3] as { body: Record<string, unknown> }).body)
      return {} as T
    },
  })
  const feature = 'egress-hostnames'
  // A process default tier announces no unscoped egress; each tier answers alone.
  const features = ['tier-process', 'tier-vm', `tier-vm:${feature}`]
  const node = { id: 'node', api_address: 'https://node.test', features }
  const egress = { allow: ['example.com'] }
  await api.put(node, 'vm', { ...spec, isolation: 'vm', egress }, 1)
  expect(bodies[0]?.egress).toEqual(egress)
  await expect(
    api.put(
      node,
      'process',
      { ...spec, image: '', isolation: 'process', egress },
      1,
    ),
  ).rejects.toThrow(feature)
  expect(bodies).toHaveLength(1)
})
