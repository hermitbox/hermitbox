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
  // The root workspace builds --locked there, so a version-only change proves its lockfile.
  expect(steps.some((step) => step.run?.includes('cargo build --locked\n'))).toBe(true)
  // Every step after version check is skipped on build_only (nothing consumer-only runs).
  const afterVersion = steps.slice(said + 1)
  expect(afterVersion.length).toBeGreaterThan(0)
  for (const step of afterVersion) expect(step.if, step.name ?? step.uses).toContain('!inputs.build_only')
})

test('shared acceptance artifacts survive a consumer rerun requested on day 30', () => {
  for (const artifact of ['ci-release-build', 'ci-e2e-bins', 'ci-template-images']) {
    const upload = jobs.build.steps.find((step) => step.with?.name === artifact)
    expect(upload, artifact).toBeDefined()
    expect(Number(upload?.with?.['retention-days']), artifact).toBeGreaterThan(30)
  }
  const expectedDownloads: Record<string, string[]> = {
    e2e: ['ci-e2e-bins'],
    tiers: ['ci-release-build', 'ci-template-images'],
    'hosting-integrations': ['ci-release-build', 'ci-e2e-bins'],
    'one-box': ['ci-release-build', 'ci-e2e-bins'],
    'cloud-init': ['ci-release-build'],
  }
  for (const [name, artifacts] of Object.entries(expectedDownloads)) {
    const consumer = jobs[name]
    expect(consumer.needs).toBe('build')
    for (const artifact of artifacts) {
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
  expect(shardExpr).toContain('[1, 2, 3]')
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

test('hosting-integrations builds alpine:hermitbox-tls required by celld worker e2e', () => {
  const joined = jobs['hosting-integrations'].steps.map((step) => step.run ?? '').join('\n')
  expect(joined).toContain('docker build -q -t alpine:hermitbox-tls')
})
