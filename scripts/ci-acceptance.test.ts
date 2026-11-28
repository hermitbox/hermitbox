// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test } from 'bun:test'

type Step = {
  name?: string
  if?: string
  uses?: string
  run?: string
  with?: Record<string, string>
  env?: Record<string, string>
}
type Job = {
  name?: string
  needs?: string | string[]
  if?: string
  strategy?: { matrix: { shard?: number[]; image?: string[] } }
  steps: Step[]
}

const file = Bun.file(new URL('../.github/workflows/ci-acceptance.yml', import.meta.url))
const { on, jobs } = Bun.YAML.parse(await file.text()) as {
  on: { workflow_call: { inputs: Record<string, { type: string; default: unknown }> } }
  jobs: Record<string, Job>
}

test('a version alone builds the daemon and release image, checks the version they say, and runs nothing else', () => {
  expect(on.workflow_call.inputs.build_only).toEqual({ type: 'boolean', default: false })
  for (const [name, job] of Object.entries(jobs)) {
    if (name === 'build') expect(job.if, name).toBeUndefined()
    else expect(job.if, name).toContain('!inputs.build_only')
  }
  const steps = jobs.build.steps
  const said = steps.findIndex((step) => step.name === "The release image's programs say this version")
  const built = steps.findIndex((step) => step.name === 'Build the release image')
  expect(said).toBeGreaterThan(built)
  expect(steps[said]?.if).toBeUndefined()
  expect(steps[said]?.run).toContain('= "hermitboxd $version"')
  expect(steps[said]?.run).toContain('= "hermitbox $version"')
  // The root workspace builds --locked there, so a version-only change proves its lockfile.
  expect(steps.some((step) => step.run?.includes('cargo build --locked\n'))).toBe(true)
  // Only what the suites would read is skipped: the image saved for them and its upload.
  const skipped = steps.filter((step) => step.if?.includes('inputs.build_only'))
  expect(skipped.map((step) => step.name ?? step.uses?.split('@')[0])).toEqual([
    'Save the release image under every tag the suites use',
    './.github/actions/upload-evidence',
  ])
  for (const step of skipped) expect(step.if).toBe('${{ !inputs.build_only }}')
})

test('the shared acceptance build survives a consumer rerun requested on day 30', () => {
  const artifact = 'ci-release-build'
  const upload = jobs.build.steps.find(step => step.with?.name === artifact)
  // Actions can queue a consumer on the last rerun day before it reaches the download.
  expect(Number(upload?.with?.['retention-days'])).toBeGreaterThan(30)
  for (const name of ['e2e', 'suites', 'one-box', 'cloud-init']) {
    const consumer = jobs[name]
    expect(consumer.needs).toBe('build')
    const downloadsBuild = consumer.steps.some(step =>
      step.uses?.startsWith('actions/download-artifact@') && step.with?.name === artifact
    )
    expect(downloadsBuild, name).toBe(true)
  }
})

test('every end-to-end shard runs its share by the recorded timings, and the evidence job reads them all', async () => {
  const shards = jobs.e2e.strategy?.matrix.shard ?? []
  expect(shards).toEqual(shards.map((_, index) => index + 1))
  const run = jobs.e2e.steps.find(step => step.run?.includes('--shard='))?.run ?? ''
  expect(run).toContain('control/e2e cli/e2e')
  expect(run).toContain('--shard="$SHARD/$SHARDS"')
  expect(run).toContain('--timings=.github/e2e-timings.json')
  const timings = await Bun.file(new URL('../.github/e2e-timings.json', import.meta.url)).json()
  expect(timings.version).toBe(1)

  const saved = jobs.e2e.steps.find(step => step.with?.name?.startsWith('control-e2e-'))
  expect(saved?.with?.name).toBe('control-e2e-${{ matrix.shard }}')
  expect(jobs['e2e-evidence'].needs).toContain('e2e')
  const fetched = jobs['e2e-evidence'].steps.find(step => step.uses?.startsWith('actions/download-artifact@'))
  expect(fetched?.with?.pattern).toBe('control-e2e-*')
})

test('every distribution of the cloud-init inventory boots on its own runner, on the schedule and on dispatch', async () => {
  const inventory = await Bun.file(
    new URL('../deploy/platforms/cloud-init/images.json', import.meta.url),
  ).json()
  const job = jobs['cloud-init']
  expect(job.strategy?.matrix.image).toEqual(inventory.map((image: { name: string }) => image.name))
  expect(job.if).toBe(
    "${{ !inputs.build_only && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}",
  )
  const boot = job.steps.find(step => step.run?.includes('control/bench/hosting-cloud-init.ts'))
  expect(boot?.env?.HERMITBOX_CLOUD_INIT_IMAGE).toBe('${{ matrix.image }}')
  expect(boot?.env?.HERMITBOX_CLOUD_INIT_IMAGE_ARCHIVE).toBeDefined()
  // Each distribution boots once, on its own runner: the one-box job boots none.
  const oneBoxBoots = jobs['one-box'].steps.some(step => step.run?.includes('hosting-cloud-init.ts'))
  expect(oneBoxBoots).toBe(false)
})
