// SPDX-License-Identifier: AGPL-3.0-only
/** Real deployment with the mandatory agent and an edge with ephemeral listeners. */
import type { AddressInfo } from 'node:net'
import { Hermitbox, type MakeRequest } from '../../sdk/typescript/src/index.ts'
import { AGENT_ROUTE_PORT } from '../src/edge-headers.ts'
import { AppRequests } from './app-requests.ts'
import { deployment } from './deployment.ts'
import { until } from './waits.ts'

/** The node accepts a repository tag prefix or one complete digest reference. */
function benchmarkImageEntry(image: string) {
  if (image.includes('@')) {
    if (!/^[^@]+@sha256:[a-f0-9]{64}$/.test(image))
      throw new Error('Invalid benchmark image digest')
    return image
  }
  const tag = image.lastIndexOf(':')
  const repository = tag > image.lastIndexOf('/') ? image.slice(0, tag) : image
  if (!repository) throw new Error('Missing benchmark image repository')
  return `${repository}:`
}

export async function agentDeployment(
  tier = process.env.HERMITBOX_TEST_TIER as
    | import('../src/isolation.ts').Isolation
    | undefined,
  options: {
    webhookAllowHosts?: string[]
    egressPolicy?: boolean
    nativeTools?: boolean
    publicToolOrigin?: boolean
    allowedImages?: string[]
    localPreviews?: boolean
    repoImage?: string
  } = {},
) {
  const image =
    process.env.HERMITBOX_IMAGE_TEST ?? 'hermitbox-static-test:latest'
  const d = await deployment({
    ...options,
    tier,
    ...(tier === 'wasm' && process.env.HERMITBOXD_STATIC_BIN
      ? { binary: process.env.HERMITBOXD_STATIC_BIN }
      : {}),
    ...(process.env.HERMITBOX_TIER_BENCH === '1'
      ? { allowedImages: [benchmarkImageEntry(image)] }
      : {}),
  })
  const edge = d.edge
  const port = (edge.listeners.get('http:80')!.address() as AddressInfo).port
  const origin = `http://127.0.0.1:${port}`
  const apps = new AppRequests(origin)
  if (!d.control.edge.agents)
    throw new Error('Missing agent capability service')
  d.control.edge.agents.localOrigin = origin
  const sdk = new Hermitbox({ url: d.control.apiUrl, key: d.credential.key })
  return {
    d,
    edge,
    origin,
    sdk,
    sandbox: (options: MakeRequest = {}) =>
      sdk.sandbox(
        tier && tier !== 'container' && tier !== 'gvisor'
          ? { ...options, image: undefined, isolation: tier }
          : options,
      ),
    route: (id: string) =>
      until('edge holds agent', async () =>
        edge.table.held.get(`${id}:${AGENT_ROUTE_PORT}`),
      ),
    app: (url: string) => apps.get(url),
    close: async () => {
      apps.close()
      await edge.stop()
      await d.close()
    },
  }
}
