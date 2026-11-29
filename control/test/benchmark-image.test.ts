// SPDX-License-Identifier: AGPL-3.0-only
/** Image policy handed to the real node configuration by the tier benchmark. */
import { expect, spyOn, test } from 'bun:test'
import { comparisonImage } from '../bench/tiers/context.ts'
import * as commands from '../bench/tiers/report.ts'
import { agentDeployment } from '../e2e/agent-context.ts'
import * as deployments from '../e2e/deployment.ts'

const digest = 'a'.repeat(64)
const repository = 'registry.example:5000/fixtures/guest'

async function configuredImages(image: string, benchmark = '1') {
  const originalImage = process.env.HERMITBOX_IMAGE_TEST
  const originalBenchmark = process.env.HERMITBOX_TIER_BENCH
  const captured = new Error('captured deployment options')
  const deploy = spyOn(deployments, 'deployment').mockRejectedValue(captured)
  try {
    process.env.HERMITBOX_IMAGE_TEST = image
    process.env.HERMITBOX_TIER_BENCH = benchmark
    await expect(agentDeployment('vm')).rejects.toBe(captured)
    expect(deploy).toHaveBeenCalledTimes(1)
    return deploy.mock.calls[0]?.[0]?.allowedImages
  } finally {
    deploy.mockRestore()
    if (originalImage === undefined) delete process.env.HERMITBOX_IMAGE_TEST
    else process.env.HERMITBOX_IMAGE_TEST = originalImage
    if (originalBenchmark === undefined) delete process.env.HERMITBOX_TIER_BENCH
    else process.env.HERMITBOX_TIER_BENCH = originalBenchmark
  }
}

test('the benchmark admits a pinned image by its complete digest', async () => {
  for (const name of [repository, `${repository}:stable`]) {
    const image = `${name}@sha256:${digest}`
    expect(await configuredImages(image)).toEqual([image])
  }
})

test('tag policies use the image repository, including registry ports', async () => {
  for (const name of ['guest', repository]) {
    expect(await configuredImages(`${name}:stable`)).toEqual([`${name}:`])
    expect(await configuredImages(name)).toEqual([`${name}:`])
  }
})

test('ordinary deployments retain their configured image policy', async () => {
  expect(await configuredImages('guest:stable', '0')).toBeUndefined()
})

test('a digest supplied to the benchmark stays pinned even without a local tag', async () => {
  const image = `${repository}@sha256:${digest}`
  expect(await comparisonImage(image)).toBe(image)
})

test('a local image with several tags keeps the selected repository and tag', async () => {
  const inspect = spyOn(commands, 'command').mockResolvedValue(
    `sha256:${digest} unrelated:alias`,
  )
  try {
    expect(await comparisonImage(`${repository}:stable`)).toBe(
      `${repository}:stable`,
    )
    expect(await comparisonImage(repository)).toBe(`${repository}:latest`)
    expect(inspect).not.toHaveBeenCalled()
    expect(await comparisonImage(`sha256:${digest}`)).toBe('unrelated:alias')
    expect(await comparisonImage(digest.slice(0, 12))).toBe('unrelated:alias')
    expect(await comparisonImage('cafe')).toBe('cafe:latest')
    inspect.mockResolvedValue(`sha256:${digest}`)
    await expect(comparisonImage(digest)).rejects.toThrow('repository tag')
  } finally {
    inspect.mockRestore()
  }
})
