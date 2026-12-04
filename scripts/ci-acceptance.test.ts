// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test } from 'bun:test'

type Step = {
  id?: string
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
  outputs?: Record<string, string>
  strategy?: { matrix: { shard?: number[]; image?: string[]; include?: Array<Record<string, string>> } }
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
    else if (name === 'release-cache') expect(job.if, name).toContain('inputs.build_only')
    else expect(job.if, name).toContain('!inputs.build_only')
  }
  const steps = jobs.build.steps
  const said = steps.findIndex((step) => step.name === "The release image's programs say this version")
  const built = steps.findIndex((step) => step.name === 'Build the release image')
  expect(said).toBeGreaterThan(built)
  expect(steps[said]?.if).toBeUndefined()
  expect(steps[said]?.run).toContain('= "hermitboxd $version"')
  expect(steps[said]?.run).toContain('= "hermitbox $version"')
  // The root workspace builds --locked in build-daemon, proving its lockfile.
  expect(jobs['build-daemon'].steps.some((step) => step.run?.includes('cargo build --locked\n'))).toBe(true)
  // Every step after version check is skipped on build_only (nothing consumer-only runs).
  const afterVersion = steps.slice(said + 1)
  expect(afterVersion.length).toBeGreaterThan(0)
  for (const step of afterVersion) expect(step.if, step.name ?? step.uses).toContain('!inputs.build_only')
})

test('shared acceptance artifacts survive a consumer rerun requested on day 30', () => {
  const producers: Record<string, string[]> = {
    build: ['ci-release-build', 'ci-e2e-bins'],
    'build-daemon': ['ci-debug-daemon'],
    'build-templates': ['ci-template-images'],
  }
  for (const [producer, artifacts] of Object.entries(producers)) {
    for (const artifact of artifacts) {
      const upload = jobs[producer].steps.find((step) => step.with?.name === artifact)
      expect(upload, `${producer} uploads ${artifact}`).toBeDefined()
      expect(Number(upload?.with?.['retention-days']), artifact).toBeGreaterThan(30)
    }
  }
  const expectedConsumers: Record<string, { needs: string[]; artifacts: string[] }> = {
    e2e: { needs: ['build', 'build-daemon', 'build-templates'], artifacts: ['ci-e2e-bins', 'ci-debug-daemon', 'ci-template-images'] },
    'tiers-wasm': { needs: ['build'], artifacts: ['ci-e2e-bins'] },
    'tiers-nodes': {
      needs: ['build', 'build-daemon', 'build-templates'],
      artifacts: ['ci-e2e-bins', 'ci-debug-daemon', 'ci-template-images', 'ci-release-build'],
    },
    hosting: { needs: ['build'], artifacts: ['ci-release-build', 'ci-e2e-bins'] },
    integrations: { needs: ['build', 'build-daemon'], artifacts: ['ci-e2e-bins', 'ci-debug-daemon'] },
    'one-box': { needs: ['build', 'build-daemon'], artifacts: ['ci-release-build', 'ci-e2e-bins', 'ci-debug-daemon'] },
    'cloud-init': { needs: ['build', 'build-daemon'], artifacts: ['ci-release-build', 'ci-e2e-bins', 'ci-debug-daemon'] },
  }
  for (const [name, expected] of Object.entries(expectedConsumers)) {
    const consumer = jobs[name]
    expect(consumer.needs, `${name} needs`).toEqual(expected.needs)
    for (const artifact of expected.artifacts) {
      const downloads = consumer.steps.some(
        (step) => step.uses?.startsWith('actions/download-artifact@') && step.with?.name === artifact,
      )
      expect(downloads, `${name} downloads ${artifact}`).toBe(true)
    }
  }
})

test('every end-to-end shard runs its balanced slice from e2e-suites.ts, and e2e-evidence reads them all', async () => {
  const shardExpr = String(jobs.e2e.strategy?.matrix.shard ?? '')
  expect(shardExpr).toContain('[1, 2, 3, 4, 5, 6]')
  expect(shardExpr).toContain('[1, 2, 3, 4]')
  const plan = jobs.e2e.steps.find((step) => step.run?.includes('scripts/e2e-suites.ts'))?.run ?? ''
  expect(plan).toContain('--timings .github/e2e-timings.json')
  const run = jobs.e2e.steps.find((step) => step.run?.includes('bun test "${files[@]}"'))?.run ?? ''
  expect(run).toContain('--timings="$RUNNER_TEMP/e2e-timings.json" --update-timings')
  const siteDeps = jobs.e2e.steps.find((step) => step.run?.includes('(cd site && bun install --frozen-lockfile --ignore-scripts)'))
  expect(siteDeps?.if).toContain("steps.plan.outputs.needs_rust == 'true'")
  const timings = await Bun.file(new URL('../.github/e2e-timings.json', import.meta.url)).json()
  expect(timings.version).toBe(1)

  const saved = jobs.e2e.steps.find((step) => step.with?.name?.startsWith('control-e2e-'))
  expect(saved?.with?.name).toBe('control-e2e-${{ matrix.shard }}')
  expect(jobs['e2e-evidence'].needs).toContain('e2e')
  const fetched = jobs['e2e-evidence'].steps.find((step) => step.uses?.startsWith('actions/download-artifact@'))
  expect(fetched?.with?.pattern).toBe('control-e2e-*')
})

test('template images use verified R2 passthrough in e2e and tiers-nodes and tiers-wasm splits into 2 parts', () => {
  const producer = jobs['build-templates']
  expect(producer.outputs?.['from-cache']).toContain('steps.build_cache.outputs.hit')
  expect(producer.outputs?.['from-cache']).toContain('steps.publish_cache.outputs.published')
  const pub = producer.steps.find((step) => step.id === 'publish_cache')
  expect(pub?.run).toContain('gh attestation verify')
  expect(pub?.run).toContain('verify-binding template-images')
  expect(pub?.run).toContain('cmp -s')
  const upload = producer.steps.find((step) => step.with?.name === 'ci-template-images')
  expect(upload?.if).toContain("steps.build_cache.outputs.hit != 'true'")
  expect(upload?.if).toContain("steps.publish_cache.outputs.published != 'true'")

  for (const name of ['e2e', 'tiers-nodes'] as const) {
    const job = jobs[name]
    const dl = job.steps.find(
      (step) => step.uses?.startsWith('actions/download-artifact@') && step.with?.name === 'ci-template-images',
    )
    expect(dl?.if, `${name} artifact download`).toContain("needs.build-templates.outputs.from-cache != 'true'")
    const r2 = job.steps.find((step) => step.run?.includes('scripts/build-artifact-cache.py fetch template-images'))
    expect(r2?.if, `${name} R2 fetch`).toContain("needs.build-templates.outputs.from-cache == 'true'")
    expect(r2?.run, `${name} R2 attestation verify`).toContain('gh attestation verify')
    expect(r2?.run, `${name} R2 binding verify`).toContain('verify-binding template-images')
  }

  const buildBins = jobs.build.steps.find((step) =>
    step.run?.includes('hermitbox-bins.tar.zst'),
  )
  expect(buildBins?.run).toContain('hermitboxd hermitbox-cli hermitbox-agent')
  for (const name of [
    'e2e',
    'tiers-wasm',
    'tiers-nodes',
    'hosting',
    'integrations',
    'one-box',
    'cloud-init',
  ] as const) {
    const unpack = jobs[name].steps.find((step) =>
      step.run?.includes('hermitbox-bins.tar.zst'),
    )
    expect(unpack?.run, `${name} unpacks hermitbox-bins.tar.zst`).toContain(
      'sha256sum -c SHA256SUMS',
    )
    expect(unpack?.run.indexOf('sha256sum -c SHA256SUMS')).toBeLessThan(
      unpack?.run.indexOf('hermitbox-bins.tar.zst') ?? -1,
    )
  }

  const wasm = jobs['tiers-wasm']
  expect(wasm.name).toBe('Wasm tier (${{ matrix.part }})')
  expect(wasm.strategy?.matrix.include).toEqual([
    {
      part: 'agent',
      files: 'control/e2e/agent.e2e.test.ts control/e2e/wasm.e2e.test.ts',
    },
    { part: 'runtime', files: 'control/e2e/field.e2e.test.ts' },
  ])
  expect(wasm.steps.some((step) => step.run?.trim() === 'bun test ${{ matrix.files }}')).toBe(true)
})

test('every distribution of the cloud-init inventory boots on its own runner on Nightly, schedule, or dispatch', async () => {
  const inventory = await Bun.file(
    new URL('../deploy/platforms/cloud-init/images.json', import.meta.url),
  ).json()
  const job = jobs['cloud-init']
  expect(job.strategy?.matrix.image).toEqual(inventory.map((image: { name: string }) => image.name))
  expect(job.if).toContain('!inputs.build_only')
  expect(job.if).toContain('inputs.full_matrix')
  expect(job.if).toContain("github.event_name == 'schedule'")
  const boot = job.steps.find((step) => step.run?.includes('control/bench/hosting-cloud-init.ts'))
  expect(boot?.env?.HERMITBOX_CLOUD_INIT_IMAGE).toBe('${{ matrix.image }}')
  expect(boot?.env?.HERMITBOX_CLOUD_INIT_IMAGE_ARCHIVE).toBeDefined()
  // Each distribution boots once, on its own runner: the one-box job boots none.
  const oneBoxBoots = jobs['one-box'].steps.some((step) => step.run?.includes('hosting-cloud-init.ts'))
  expect(oneBoxBoots).toBe(false)
})

test('every workflow job using a local action checks out the repository before calling it', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = join(import.meta.dir, '../.github/workflows')
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.yml')).sort()) {
    const doc = Bun.YAML.parse(readFileSync(join(dir, name), 'utf8')) as {
      jobs?: Record<string, { steps?: Step[] }>
    }
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      const steps = job.steps ?? []
      const localIdx = steps.findIndex((s) => s.uses?.startsWith('./.github/actions/'))
      if (localIdx < 0) continue
      const checkoutIdx = steps.findIndex((s) => s.uses?.startsWith('actions/checkout@'))
      expect(checkoutIdx, `${name}/${jobName} needs actions/checkout before ${steps[localIdx]?.uses}`).toBeGreaterThanOrEqual(0)
      expect(checkoutIdx, `${name}/${jobName} checkout must precede local action`).toBeLessThan(localIdx)
    }
  }
})

test('every Acceptance job enabling native tools seccomp also loads fuse and enforcing AppArmor policy', () => {
  for (const [jobName, job] of Object.entries(jobs)) {
    const usesSeccomp = job.steps.some((step) => step.env?.HERMITBOX_NATIVE_TOOLS_SECCOMP)
    if (!usesSeccomp) continue
    const joined = job.steps.map((step) => step.run ?? '').join('\n')
    expect(joined, `${jobName} must load fuse`).toContain('modprobe fuse')
    expect(joined, `${jobName} must load enforcing AppArmor profile`).toContain(
      'apparmor_parser -r deploy/hermitbox-native-tools.apparmor',
    )
    expect(joined, `${jobName} must export HERMITBOX_NATIVE_TOOLS_APPARMOR`).toContain(
      'HERMITBOX_NATIVE_TOOLS_APPARMOR=hermitbox-native-tools',
    )
  }
})

test('integrations builds alpine:hermitbox-tls while hosting stays free of Rust and celld', () => {
  const integrationsJoined = jobs.integrations.steps.map((step) => step.run ?? '').join('\n')
  expect(integrationsJoined).toContain('docker build -q -t alpine:hermitbox-tls')
  expect(jobs.integrations.steps.some((step) => step.with?.name === 'ci-release-build')).toBe(false)
  const hostingUses = jobs.hosting.steps.map((step) => step.uses ?? '').join('\n')
  const hostingJoined = jobs.hosting.steps.map((step) => step.run ?? '').join('\n')
  expect(hostingUses).not.toContain('rust-build-cache')
  expect(hostingJoined).not.toContain('celld')
})
