// SPDX-License-Identifier: AGPL-3.0-only
/** The tools and VM builders verify pinned inputs on cold and warm runners alike. */
import { expect, test } from 'bun:test'

type Step = { uses?: string; name?: string; if?: string; run?: string; with?: Record<string, string> }
async function yaml(path: string) {
  return Bun.YAML.parse(await Bun.file(new URL('../' + path, import.meta.url)).text())
}
const host = (await yaml('.github/workflows/any-host.yml')).jobs as Record<string, { steps: Step[] }>
const vm = (await yaml('.github/workflows/any-host-vm.yml')).jobs as typeof host
const cache = (step: Step) => step.uses?.startsWith('actions/cache@')

test('the process and desktop builds restore the input cache before verifying their archives', () => {
  const steps = host['process-tools'].steps
  const index = steps.findIndex((step) => cache(step) && step.with?.path === '${{ runner.temp }}/tool-inputs')
  expect(index).toBeGreaterThan(-1)
  expect(steps[index].with?.key).toContain("hashFiles(")
  expect(steps[index].with?.key).toContain('templates/process-tools/artifacts.json')
  expect(steps[index].with?.key).toContain('templates/process-tools/*.lock.json')
  expect(steps[index].with?.['restore-keys']).toBeUndefined()
  const build = steps.findIndex((step) => step.run?.includes('templates/process-tools/build.py'))
  expect(build).toBeGreaterThan(index)
  expect(steps[build].if).toBeUndefined()
})

test('VM release and experiment runners share the same pinned raw archives and still verify them', async () => {
  const action = './.github/actions/cache-vm-archives'
  for (const [steps, recipe] of [
    [host['vm-artifacts'].steps, 'templates/vm-tools/release.sh'],
    [vm.inputs.steps, 'build.sh" inventory'],
  ] as const) {
    const restored = steps.findIndex((step) => step.uses === action)
    expect(restored).toBeGreaterThan(-1)
    const build = steps.findIndex((step) => step.run?.includes(recipe))
    expect(build).toBeGreaterThan(restored)
    expect(steps[build].if).toBeUndefined()
  }
  const steps = (await yaml(action + '/action.yml')).runs.steps as Step[]
  const upstream = steps.find(cache)?.with
  expect(upstream?.path).toBe('${{ runner.temp }}/vm-archives/*.archive')
  expect(upstream?.key).toContain("hashFiles(")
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
for (const [name, steps, path] of [
  ['process and desktop build', host['process-tools'].steps, '${{ runner.temp }}/tool-inputs'],
  ['shared VM archive action', vmArchiveSteps, '${{ runner.temp }}/vm-archives/*.archive'],
  ['VM network experiment', vm.inputs.steps, '${{ runner.temp }}/vm-network-archives/*.archive'],
] as const) {
  test(`${name} restores raw archives on ordinary runs and fetches them again on the weekly schedule`, () => {
    const restores = steps.filter((step) => cache(step) && step.with?.path === path)
    expect(restores).toHaveLength(1)
    expect(restores[0].if).toBe("github.event_name != 'schedule'")
  })
}

test('main alone, after its pushes, copies verified inputs to the input mirror, with OIDC and no secret', async () => {
  type Job = { permissions?: Record<string, string>; steps: Step[] }
  const workflows = {
    'any-host.yml': host as Record<string, Job>,
    'any-host-vm.yml': vm as Record<string, Job>,
    'ci.yml': (await yaml('.github/workflows/ci.yml')).jobs as Record<string, Job>,
    'ci-acceptance.yml': (await yaml('.github/workflows/ci-acceptance.yml')).jobs as Record<string, Job>,
    'engines.yml': (await yaml('.github/workflows/engines.yml')).jobs as Record<string, Job>,
  }
  const expected: Record<string, string[]> = {
    'any-host.yml/process-tools': ['"$RUNNER_TEMP/tool-inputs"'],
    'any-host.yml/vm-artifacts': ['"$RUNNER_TEMP/vm-archives"'],
    'any-host-vm.yml/inputs': ['"$RUNNER_TEMP/vm-archives"', '"$RUNNER_TEMP/vm-network-archives"'],
  }
  const uploading: string[] = []
  const identified: string[] = []
  for (const [file, jobs] of Object.entries(workflows)) {
    for (const [name, job] of Object.entries(jobs)) {
      if (job.permissions?.['id-token'] === 'write') identified.push(`${file}/${name}`)
      const steps = job.steps ?? []
      const upload = steps.findIndex((step) => step.run?.includes('scripts/mirror-inputs.py'))
      if (upload < 0) continue
      uploading.push(`${file}/${name}`)
      const step = steps[upload]
      expect(step.if).toBe("${{ !cancelled() && github.ref == 'refs/heads/main' && github.event_name == 'push' }}")
      expect(step.run).toBe(`python3 scripts/mirror-inputs.py ${expected[`${file}/${name}`]?.join(' ')}`)
      expect(JSON.stringify(step)).not.toContain('secrets.')
    }
  }
  expect(uploading.sort()).toEqual(Object.keys(expected).sort())
  expect(identified.sort()).toEqual(Object.keys(expected).sort())
})
