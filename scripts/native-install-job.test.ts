// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Check which jobs wait for the signed bundle and exercise the native acceptance image handoff.
 * Ordinary runs collect 1 sample per cohort on a single runner; Nightly/schedule/measure_hermitbox
 * collect 30 samples across 3 parallel runners, joined by native-evidence under installed-native-tools.
 */
import { expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  mergeEvidence,
  mergeMeasurements,
  NATIVE_EVIDENCE,
  NATIVE_MEASUREMENTS,
  NATIVE_SAMPLE_COUNT,
  NATIVE_SAMPLE_KINDS,
  sampleCount,
  selectedSamples,
} from '../deploy/native-samples.ts'

type Step = {
  id?: string
  if?: string
  name?: string
  run?: string
  uses?: string
  with?: Record<string, string>
  env?: Record<string, string>
}
type Entry = { part: string; title: string; checks: string; samples: string }
type Job = {
  if?: string
  needs?: string | string[]
  outputs?: Record<string, string>
  strategy?: { matrix: { include: string | Entry[] } }
  steps: Step[]
}
const { jobs } = Bun.YAML.parse(
  await Bun.file(new URL('../.github/workflows/any-host.yml', import.meta.url)).text(),
) as { jobs: Record<string, Job> }
const parts = ['native-install', 'native-vm', 'native-image'] as const
const acceptance = (job: Job) => job.steps.find((step) => step.run === 'bash deploy/native-host-acceptance.sh')

function evaluateNativeMatrix(full: boolean): { samples: number; entries: Entry[] } {
  const step = jobs.changes.steps.find((s) => s.id === 'native_matrix')
  if (!step?.run) throw new Error('Missing native_matrix step in any-host.yml')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-native-matrix-'))
  try {
    const out = join(dir, 'output')
    writeFileSync(out, '')
    const res = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step.run], {
      env: { ...process.env, FULL: String(full), GITHUB_OUTPUT: out },
    })
    expect(res.exitCode, res.stderr.toString()).toBe(0)
    const kv = Object.fromEntries(
      readFileSync(out, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const i = line.indexOf('=')
          return [line.slice(0, i), line.slice(i + 1)]
        }),
    )
    return { samples: Number(kv.samples), entries: JSON.parse(kv.matrix) as Entry[] }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the signed bundle releases the leaf runners while native install acceptance runs independently', () => {
  for (const name of parts) {
    expect(jobs[name]).toBeDefined()
    expect(jobs[name].needs).toContain('bundle')
  }
  for (const name of ['containers', 'containers-extra', 'booted', 'booted-extra', 'user-engine', 'user-engine-extra', 'server'])
    expect(jobs[name].needs).toEqual(['changes', 'bundle'])
  const commands = parts.flatMap((name) => jobs[name].steps.map((step) => step.run)).join('\n')
  const producer = jobs.bundle.steps.map((step) => step.run).join('\n')
  for (const script of ['deploy/native-host-acceptance.sh', 'native-container-acceptance.sh', 'deploy/bundle-smoke.sh']) {
    expect(commands).toContain(script)
    expect(producer).not.toContain(script)
  }
  for (const name of parts) {
    const steps = jobs[name].steps
    const run = steps.map((step) => step.run).join('\n')
    expect(steps.map((step) => step.with?.name)).toContain('process-tool-runtime')
    expect(run).toContain('scripts/build-artifact-cache.py fetch process-tools')
    expect(run).toContain('bash deploy/host-artifacts.sh')
    expect(run).toContain('sha256sum -c host-parts/TRANSPORT.sha256')
    expect(run).toContain('sha256sum -c SHA256SUMS')
    expect(run).toContain('sudo rm -rf /usr/local/lib/android')
  }
  const vm = jobs['native-vm']
  expect(vm.needs).toContain('vm-artifacts')
  const names = vm.steps.map((step) => step.with?.name)
  for (const name of ['vm-installed-preview', 'vm-source-archive']) expect(names).toContain(name)
  expect(vm.steps.find((step) => step.id === 'vm_inputs')?.env).toEqual({
    HERMITBOX_VM_RUNTIME_DESCRIPTOR: '${{ needs.bundle.outputs.vm-runtime-descriptor }}',
    HERMITBOX_VM_SOURCES_DESCRIPTOR: '${{ needs.bundle.outputs.vm-sources-descriptor }}',
  })
  expect(acceptance(vm)?.env?.HERMITBOX_NATIVE_VM).toBe('on')
  expect(acceptance(vm)?.env?.HERMITBOX_BENCH_REPETITIONS).toBe('${{ needs.changes.outputs.native_samples }}')
  expect(names).toContain('hermitbox-vm-baseline')
  const upload = jobs.bundle.steps.find((step) => step.with?.name === 'native-acceptance-image')
  const download = jobs['native-image'].steps.find((step) => step.with?.name === 'native-acceptance-image')
  expect(upload?.with?.['if-no-files-found']).toBe('error')
  expect(download?.with?.['digest-mismatch']).toBe('error')
  const image = jobs['native-image'].steps
  const prepare = image.findIndex((step) => step.run === 'bash deploy/native-host-acceptance.sh')
  expect(image[prepare].env?.HERMITBOX_NATIVE_HOST_INSTALL).toBe('off')
  expect(prepare).toBeLessThan(image.findIndex((step) => step.run?.includes('native-container-acceptance.sh')))
})

test('both ordinary (1 sample) and full-matrix (30 samples) modes cover every tool check and cohort once', () => {
  expect(jobs['native-install'].strategy?.matrix.include).toBe('${{ fromJSON(needs.changes.outputs.native_matrix) }}')
  expect(acceptance(jobs['native-install'])?.env).toEqual({
    HERMITBOX_NATIVE_VM: 'off',
    HERMITBOX_NATIVE_CHECKS: '${{ matrix.checks }}',
    HERMITBOX_NATIVE_SAMPLES: '${{ matrix.samples }}',
    HERMITBOX_NATIVE_SAMPLE_COUNT: '${{ needs.changes.outputs.native_samples }}',
  })
  const vm = acceptance(jobs['native-vm'])?.env
  expect(vm?.HERMITBOX_NATIVE_CHECKS).toBe('off')

  const ordinary = evaluateNativeMatrix(false)
  expect(ordinary.samples).toBe(1)
  expect(ordinary.entries).toHaveLength(1)
  const full = evaluateNativeMatrix(true)
  expect(full.samples).toBe(NATIVE_SAMPLE_COUNT)
  expect(full.entries).toHaveLength(3)

  for (const { entries } of [ordinary, full]) {
    expect(entries.filter((entry) => entry.checks === 'on')).toHaveLength(1)
    for (const entry of entries) expect(['on', 'off']).toContain(entry.checks)
    const cohorts = [...entries.map((entry) => entry.samples), vm?.HERMITBOX_NATIVE_SAMPLES ?? '']
      .flatMap((value) => selectedSamples(value))
      .sort()
    expect(cohorts).toEqual([...NATIVE_SAMPLE_KINDS].sort())
    expect(new Set(entries.map((entry) => entry.part)).size).toBe(entries.length)
  }
  expect(acceptance(jobs['native-image'])).toBeDefined()
  expect(jobs['native-install'].steps.some((step) => step.with?.name === 'native-acceptance-image')).toBe(false)
  expect(jobs['native-vm'].steps.some((step) => step.with?.name === 'native-acceptance-image')).toBe(false)
})

test('one job retains every part under the artifact name the evidence always had', () => {
  const evidence = jobs['native-evidence']
  for (const name of parts) expect(evidence.needs).toContain(name)
  expect(evidence.if).toBe(
    "${{ !cancelled() && needs.bundle.result == 'success' && needs.changes.outputs.release != 'true' }}",
  )
  const download = evidence.steps.find((step) => step.with?.pattern)
  expect(download?.with?.pattern).toBe(`${NATIVE_EVIDENCE}-*`)
  expect(download?.with?.['digest-mismatch']).toBe('error')
  const upload = evidence.steps.find((step) => step.with?.name === NATIVE_EVIDENCE)
  expect(upload?.if).toBe('${{ !cancelled() }}')
  expect(upload?.with?.['if-no-files-found']).toBe('error')
  const mergeStep = evidence.steps.find((step) => step.run?.includes('deploy/native-samples.ts merge'))
  expect(mergeStep?.env?.HERMITBOX_NATIVE_SAMPLE_COUNT).toBe('${{ needs.changes.outputs.native_samples }}')
  const uploads = parts.flatMap((name) =>
    jobs[name].steps
      .filter((step) => step.with?.name?.startsWith(`${NATIVE_EVIDENCE}-`))
      .map((step) => ({ step, name })),
  )
  for (const { step } of uploads) {
    expect(step.if).toBe('always()')
    expect(step.with?.['if-no-files-found']).toBe('error')
  }
  const paths = uploads.map(({ step }) => step.with?.path ?? '').join('\n')
  for (const file of [
    'native-user-acceptance.log',
    NATIVE_MEASUREMENTS,
    'vm-installed-measurements.json',
    'vm-memory-fixture.log',
    'native-host-artifact-server.log',
    'native-host-release-server.log',
    'native-python-sdk-install.log',
    'native-default-image.log',
  ])
    expect(paths).toContain(`\${{ runner.temp }}/${file}`)
})

test('cohorts and sample count are validated and joined only when their hosts agree', () => {
  expect(sampleCount(undefined)).toBe(NATIVE_SAMPLE_COUNT)
  expect(sampleCount('1')).toBe(1)
  expect(sampleCount('30')).toBe(30)
  expect(() => sampleCount('0')).toThrow(/Invalid/)
  expect(selectedSamples(undefined)).toEqual([...NATIVE_SAMPLE_KINDS])
  expect(selectedSamples('none')).toEqual([])
  expect(selectedSamples('ssh,browser')).toEqual(['browser', 'ssh'])
  expect(() => selectedSamples('')).toThrow(/Unknown/)
  expect(() => selectedSamples('python,python')).toThrow(/twice/)
  expect(() => selectedSamples('wasm')).toThrow(/Unknown/)
  const host = { uid: 1001, preset: 'user', landlockAbi: 8, unit: 'ms' }
  const merged = mergeMeasurements([
    { ...host, samples: { ssh: [3], desktop: [2] } },
    { ...host, samples: { browser: [1] } },
  ])
  expect(merged).toEqual({ ...host, samples: { browser: [1], desktop: [2], ssh: [3] } })
  expect(Object.keys(merged.samples)).toEqual(['browser', 'desktop', 'ssh'])
  expect(() => mergeMeasurements([{ ...host, samples: { ssh: [1] } }, { ...host, samples: { ssh: [2] } }])).toThrow(/twice/)
  expect(() => mergeMeasurements([{ ...host, samples: {} }, { ...host, landlockAbi: 7, samples: {} }])).toThrow(/landlockAbi/)
  const { uid: _, ...lacking } = host
  expect(() => mergeMeasurements([{ ...host, samples: {} }, { ...lacking, samples: {} }])).toThrow(/uid/)
  expect(() => mergeMeasurements([])).toThrow()
})

test('the evidence job keeps every part and reports a cohort it lacks after writing', () => {
  const step = jobs['native-evidence'].steps.find((step) => step.run?.includes('deploy/native-samples.ts merge'))
  if (!step?.run) throw new Error('The evidence job must join the parts')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-native-evidence-'))
  try {
    const host = { uid: 1001, preset: 'user', isolation: 'process' }
    const cohort = Array.from({ length: NATIVE_SAMPLE_COUNT }, (_, index) => index)
    const part = (name: string, files: Record<string, string>) => {
      mkdirSync(join(dir, 'native-parts', `${NATIVE_EVIDENCE}-${name}`), { recursive: true })
      for (const [file, text] of Object.entries(files))
        writeFileSync(join(dir, 'native-parts', `${NATIVE_EVIDENCE}-${name}`, file), text)
    }
    const report = (kinds: string[]) =>
      `${JSON.stringify({ ...host, samples: Object.fromEntries(kinds.map((kind) => [kind, cohort])) }, null, 2)}\n`
    part('tools', { 'native-user-acceptance.log': 'tools\n', [NATIVE_MEASUREMENTS]: report(['python']) })
    part('browser-javascript', { [NATIVE_MEASUREMENTS]: report(['browser', 'javascript']) })
    part('vm', { 'vm-installed-measurements.json': '{}\n', 'native-user-acceptance.log': 'vm\n' })
    part('image', { 'native-default-image.log': 'image\n' })
    const run = (extraEnv: Record<string, string> = {}) =>
      Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step.run as string], {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, RUNNER_TEMP: dir, ...extraEnv },
      })
    const out = join(dir, NATIVE_EVIDENCE)
    const short = run()
    expect(short.exitCode).toBe(1)
    expect(short.stderr.toString()).toContain('desktop, ssh')
    expect(readFileSync(join(out, 'vm/native-user-acceptance.log'), 'utf8')).toBe('vm\n')
    expect(readFileSync(join(out, 'tools/native-user-acceptance.log'), 'utf8')).toBe('tools\n')
    expect(readFileSync(join(out, 'image/native-default-image.log'), 'utf8')).toBe('image\n')
    expect(existsSync(join(out, 'vm/vm-installed-measurements.json'))).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(join(out, NATIVE_MEASUREMENTS), 'utf8')).samples)).toEqual([
      'browser',
      'python',
      'javascript',
    ])
    part('desktop-ssh', { [NATIVE_MEASUREMENTS]: report(['desktop', 'ssh']) })
    const whole = run()
    expect(whole.exitCode, whole.stderr.toString()).toBe(0)
    const merged = readFileSync(join(out, NATIVE_MEASUREMENTS), 'utf8')
    expect(merged).toBe(report([...NATIVE_SAMPLE_KINDS]))
    expect(mergeEvidence(join(dir, 'native-parts'), out)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('native acceptance loads only the image archive the producer exported', () => {
  const save = jobs.bundle.steps.find((step) => step.id === 'save_image')
  const load = jobs['native-image']?.steps.find((step) => step.id === 'load_image')
  if (!save?.run || !load?.run) throw new Error('Native acceptance needs the bundle image from its producer')
  expect(load.env?.HERMITBOX_IMAGE_SHA256).toBe('${{ needs.bundle.outputs.image-sha256 }}')
  expect(jobs.bundle.outputs?.['image-sha256']).toBe('${{ steps.save_image.outputs.sha256 || steps.host_bundle_cache.outputs.image_sha256 }}')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-native-image-'))
  try {
    const docker = join(dir, 'docker')
    writeFileSync(docker, [
      '#!/bin/sh', 'set -eu', 'case "$1" in',
      '  save) test "$2" = hermitbox-host-bundle && cat "$RUNNER_TEMP/source" && exit "${SAVE_STATUS:-0}" ;;',
      '  load) cat > "$RUNNER_TEMP/loaded" ;;',
      '  *) exit 2 ;;', 'esac', '',
    ].join('\n'), { mode: 0o755 })
    // Provide a lightweight zstd stand-in if the local machine lacks zstd (runners ship it).
    if (!Bun.which('zstd')) {
      writeFileSync(join(dir, 'zstd'), [
        '#!/bin/sh', 'set -eu',
        'out=""', 'dc=0',
        'while [ $# -gt 0 ]; do case "$1" in -dc) dc=1; shift ;; -o) out=$2; shift 2 ;; -*) shift ;; *) file=$1; shift ;; esac; done',
        'if [ "$dc" = 1 ]; then cat "$file"; else cat > "$out"; fi',
      ].join('\n'), { mode: 0o755 })
    }
    writeFileSync(join(dir, 'source'), 'retained image bytes')
    const output = join(dir, 'output')
    const run = (script: string, extra: Record<string, string> = {}) =>
      Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', script], {
        cwd: dir,
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, PATH: `${dir}:${process.env.PATH}`, ...extra },
      })
    const failed = run(save.run, { SAVE_STATUS: '23' })
    expect(failed.exitCode).toBe(23)
    expect(existsSync(output)).toBe(false)
    const saved = run(save.run)
    expect(saved.exitCode, saved.stderr.toString()).toBe(0)
    const digest = readFileSync(output, 'utf8').trim()
    expect(digest).toMatch(/^sha256=[0-9a-f]{64}$/)
    const verify = { HERMITBOX_IMAGE_SHA256: digest.slice('sha256='.length) }
    const archive = join(dir, 'native-acceptance-image.tar.zst')
    const original = readFileSync(archive)
    appendFileSync(archive, 'changed in transit')
    expect(run(load.run, verify).exitCode).not.toBe(0)
    expect(existsSync(join(dir, 'loaded'))).toBe(false)
    writeFileSync(archive, original)
    const loaded = run(load.run, verify)
    expect(loaded.exitCode, loaded.stderr.toString()).toBe(0)
    expect(readFileSync(join(dir, 'loaded'), 'utf8')).toBe('retained image bytes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
