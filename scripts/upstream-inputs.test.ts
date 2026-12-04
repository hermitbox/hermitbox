// SPDX-License-Identifier: AGPL-3.0-only
/** The tools and VM builders verify pinned inputs on cold and warm runners alike, and only
 * trusted main runs write to the input mirror or R2 caches with OIDC and no secrets. */
import { expect, test } from 'bun:test'

type Step = { id?: string; uses?: string; name?: string; if?: string; run?: string; with?: Record<string, string> }
async function yaml(path: string) {
  return Bun.YAML.parse(await Bun.file(new URL('../' + path, import.meta.url)).text())
}
const host = (await yaml('.github/workflows/any-host.yml')).jobs as Record<string, { steps: Step[] }>
const vm = (await yaml('.github/workflows/any-host-vm.yml')).jobs as typeof host
const cache = (step: Step) => step.uses?.startsWith('actions/cache@')

test('the process and desktop builds restore the input cache before verifying their archives on a build cache miss', () => {
  const steps = host['process-tools'].steps
  const buildCache = steps.findIndex((step) => step.id === 'build_cache')
  expect(buildCache).toBeGreaterThan(-1)
  expect(steps[buildCache].run).toContain('scripts/build-artifact-cache.py fetch process-tools')
  const index = steps.findIndex((step) => cache(step) && step.with?.path === '${{ runner.temp }}/tool-inputs')
  expect(index).toBeGreaterThan(buildCache)
  expect(steps[index].with?.key).toContain('hashFiles(')
  expect(steps[index].with?.key).toContain('templates/process-tools/artifacts.json')
  expect(steps[index].with?.key).toContain('templates/process-tools/*.lock.json')
  expect(steps[index].with?.['restore-keys']).toBeUndefined()
  const build = steps.findIndex((step) => step.run?.includes('templates/process-tools/build.py'))
  expect(build).toBeGreaterThan(index)
  expect(steps[build].if).toBe("steps.build_cache.outputs.hit != 'true'")
})

test('VM release and experiment runners share the same pinned raw archives and still verify them', async () => {
  const action = './.github/actions/cache-vm-archives'
  for (const [steps, recipe, missCondition] of [
    [host['vm-artifacts'].steps, 'templates/vm-tools/release.sh', "steps.build_cache.outputs.hit != 'true'"],
    [vm.inputs.steps, 'build.sh" inventory', undefined],
  ] as const) {
    const restored = steps.findIndex((step) => step.uses === action)
    expect(restored).toBeGreaterThan(-1)
    const build = steps.findIndex((step) => step.run?.includes(recipe))
    expect(build).toBeGreaterThan(restored)
    expect(steps[build].if).toBe(missCondition)
  }
  const steps = (await yaml(action + '/action.yml')).runs.steps as Step[]
  const upstream = steps.find(cache)?.with
  expect(upstream?.path).toBe('${{ runner.temp }}/vm-archives/*.archive')
  expect(upstream?.key).toContain('hashFiles(')
  for (const pin of ['candidates.json', '*-inputs.json', 'kernel-source.json']) expect(upstream?.key).toContain(pin)
  expect(upstream?.['restore-keys']).toBeUndefined()
})

test('the VM experiment reuses its network inputs independently of release archives', async () => {
  const steps = vm.inputs.steps
  const restored = steps.findIndex((step) => cache(step) && step.with?.path === '${{ runner.temp }}/vm-network-archives/*.archive')
  expect(restored).toBeGreaterThan(-1)
  const run = steps.findIndex((step) => step.run?.includes('build.sh" network-inputs'))
  expect(run).toBeGreaterThan(restored)
  expect(steps[run].if).toBeUndefined()
  expect(steps[restored].with?.key).toContain("hashFiles('templates/vm-tools/network/inputs.json')")
  const recipe = await Bun.file(new URL('../templates/vm-tools/build.sh', import.meta.url)).text()
  expect(recipe).toContain('network_prepare.py --root "$RUNNER_TEMP/vm-network-inputs" --cache "$RUNNER_TEMP/vm-network-archives"')
})

const vmArchiveSteps = (await yaml('.github/actions/cache-vm-archives/action.yml')).runs.steps as Step[]
for (const [name, steps, path, expectedIf] of [
  [
    'process and desktop build',
    host['process-tools'].steps,
    '${{ runner.temp }}/tool-inputs',
    "github.event_name != 'schedule' && steps.build_cache.outputs.hit != 'true'",
  ],
  ['shared VM archive action', vmArchiveSteps, '${{ runner.temp }}/vm-archives/*.archive', "github.event_name != 'schedule'"],
  ['VM network experiment', vm.inputs.steps, '${{ runner.temp }}/vm-network-archives/*.archive', "github.event_name != 'schedule'"],
] as const) {
  test(`${name} restores raw archives on ordinary runs and fetches them again on the weekly schedule`, () => {
    const restores = steps.filter((step) => cache(step) && step.with?.path === path)
    expect(restores).toHaveLength(1)
    expect(restores[0].if).toBe(expectedIf)
  })
}

test('main alone, after its pushes, copies verified inputs to the input mirror, with OIDC and no secret', async () => {
  type Job = { permissions?: Record<string, string>; steps?: Step[] }
  const workflows = {
    'any-host.yml': host as Record<string, Job>,
    'any-host-vm.yml': vm as Record<string, Job>,
    'ci.yml': (await yaml('.github/workflows/ci.yml')).jobs as Record<string, Job>,
    'ci-acceptance.yml': (await yaml('.github/workflows/ci-acceptance.yml')).jobs as Record<string, Job>,
    'engines.yml': (await yaml('.github/workflows/engines.yml')).jobs as Record<string, Job>,
  }
  const expectedMirror: Record<string, { args: string[]; cond: string }> = {
    'any-host.yml/process-tools': {
      args: ['"$RUNNER_TEMP/tool-inputs"'],
      cond: "${{ !cancelled() && steps.build_cache.outputs.hit != 'true' && github.ref == 'refs/heads/main' && github.event_name == 'push' }}",
    },
    'any-host.yml/vm-artifacts': {
      args: ['"$RUNNER_TEMP/vm-archives"'],
      cond: "${{ !cancelled() && steps.build_cache.outputs.hit != 'true' && steps.upstream_cache.outputs.hit != 'true' && github.ref == 'refs/heads/main' && github.event_name == 'push' }}",
    },
    'any-host-vm.yml/inputs': {
      args: ['"$RUNNER_TEMP/vm-archives"', '"$RUNNER_TEMP/vm-network-archives"'],
      cond: "${{ !cancelled() && github.ref == 'refs/heads/main' && github.event_name == 'push' }}",
    },
  }
  // Every job with id-token: write uses it solely for OIDC auth to cache.hbx.sh (input mirror,
  // R2 sccache, or R2 build cache) or SLSA provenance attestation, with no static secrets.
  const uploading: string[] = []
  for (const [file, jobs] of Object.entries(workflows)) {
    for (const [name, job] of Object.entries(jobs)) {
      const steps = job.steps ?? []
      const hasOidcConsumer =
        steps.some((step) => step.uses === './.github/actions/rust-build-cache') ||
        steps.some((step) => step.uses?.startsWith('actions/attest-build-provenance@')) ||
        steps.some((step) => step.run?.includes('scripts/mirror-inputs.py')) ||
        steps.some((step) => step.run?.includes('scripts/build-artifact-cache.py'))
      if (job.permissions?.['id-token'] === 'write' && steps.length > 0) {
        expect(hasOidcConsumer, `${file}/${name} id-token: write`).toBe(true)
      }
      const upload = steps.findIndex((step) => step.run?.includes('scripts/mirror-inputs.py'))
      if (upload < 0) continue
      uploading.push(`${file}/${name}`)
      const step = steps[upload]
      const expected = expectedMirror[`${file}/${name}`]
      expect(job.permissions?.['id-token'], `${file}/${name}`).toBe('write')
      expect(step.if).toBe(expected?.cond)
      expect(step.run).toBe(`python3 scripts/mirror-inputs.py ${expected?.args.join(' ')}`)
      expect(JSON.stringify(step)).not.toContain('secrets.')
    }
  }
  expect(uploading.sort()).toEqual(Object.keys(expectedMirror).sort())
})
