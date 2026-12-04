// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise the source handoff from bundle creation to a booted runner with an empty workspace. */
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = {
  id?: string
  name?: string
  run?: string
  uses?: string
  with?: Record<string, string>
  env?: Record<string, string>
}
type Job = { if?: string; needs?: string | string[]; outputs?: Record<string, string>; steps: Step[] }
const file = Bun.file(new URL('../.github/workflows/any-host.yml', import.meta.url))
const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Job> }
const { bundle, booted } = jobs
const pack = bundle.steps.find((step) => step.id === 'booted_inputs')
const unpack = booted.steps.find((step) => step.name === 'Verify and unpack booted acceptance inputs')

test('bundle packaging reuses GHCR release-program layers without a duplicate release-build job', () => {
  expect(jobs['release-build']).toBeUndefined()
  expect(jobs['process-tools'].needs).toBe('changes')
  expect(jobs['vm-artifacts'].needs).toBe('changes')
  expect(jobs['vm-artifacts'].if).toContain("needs.changes.outputs.vm == 'true' || needs.changes.outputs.full_matrix == 'true'")
  expect(jobs['vm-artifacts'].if).toContain("needs.changes.outputs.release == 'true'")
  expect(bundle.needs).toEqual(['changes', 'process-tools', 'vm-artifacts'])
  const assemble = bundle.steps.find((step) => step.uses?.startsWith('docker/build-push-action@'))
  expect(assemble?.with?.['cache-from']).toBe('${{ steps.release_cache.outputs.cache_from }}')
  expect(assemble?.with?.context).toBe('.')
  expect(assemble?.with?.target).toBe('release')
  expect(assemble?.with?.tags).toBe('hermitbox-host-bundle')
  expect(String(assemble?.with?.load)).toBe('true')
  const bundleRun = bundle.steps.map((step) => step.run).join('\n')
  expect(bundleRun).toContain('scripts/build-artifact-cache.py fetch host-bundle')
  expect(bundleRun).toContain('deploy/bundle.py')
  expect(bundleRun).toContain('--stage-only')
  expect(bundleRun).toContain('--pack-from')

  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
  const stages = dockerfile.split(/^FROM /m).slice(1)
  const stage = (name: string) => stages.find((stage) => stage.split('\n', 1)[0].endsWith(` AS ${name}`))
  for (const name of ['build', 'javascript']) {
    expect(stage(name)).toBeDefined()
    expect(stage(name)).not.toMatch(/^COPY deploy\/? (?:deploy\/?|\.)$/m)
    expect(stage(name)).not.toContain('ARG HERMITBOX_PREVIEW_PUBLIC_KEY')
    expect(stage('release-programs')).toContain(`COPY --from=${name} `)
  }
})

test('VM archives and the guest fixture come from the release recipe or verified ancestor R2 cache', () => {
  const producer = jobs['vm-artifacts']
  expect(producer).toBeDefined()
  expect(producer.needs).toBe('changes')
  expect(bundle.needs).toContain('vm-artifacts')
  expect(producer.outputs).toEqual({
    'runtime-descriptor': '${{ steps.descriptors.outputs.runtime-descriptor }}',
    'sources-descriptor': '${{ steps.descriptors.outputs.sources-descriptor }}',
  })
  const command = producer.steps.map((step) => step.run).join('\n')
  expect(command).toContain('scripts/build-artifact-cache.py fetch vm-upstream')
  expect(command).toContain('scripts/build-artifact-cache.py verify-binding vm-upstream')
  expect(command).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(command).toContain('bash templates/vm-tools/release.sh')
  expect(command).toContain('vm-build-tools/go/go/bin/go')
  expect(command).toContain('./cmd/serve')
  const bundleRun = bundle.steps.map((step) => step.run).join('\n')
  expect(bundleRun).not.toContain('templates/vm-tools/release.sh')
  expect(bundleRun).toContain('scripts/build-artifact-cache.py fetch-ancestor vm-artifacts')
  expect(bundleRun).toContain('scripts/build-artifact-cache.py verify-binding vm-artifacts')
  for (const name of ['vm-installed-preview', 'vm-source-archive']) {
    const upload = producer.steps.find((step) => step.with?.name === name)
    expect(upload?.with?.['if-no-files-found']).toBe('error')
    const vmDownload = jobs['native-vm'].steps.find((step) => step.with?.name === name)
    expect(vmDownload?.with?.['digest-mismatch']).toBe('error')
  }
  const vmRun = jobs['native-vm'].steps.map((step) => step.run).join('\n')
  expect(vmRun).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(vmRun).toContain('scripts/build-artifact-cache.py verify-binding vm-artifacts')
  const rootDownload = jobs.server.steps.find((step) => step.with?.name === 'vm-installed-preview')
  expect(rootDownload?.with?.['digest-mismatch']).toBe('error')
  const serverRun = jobs.server.steps.map((step) => step.run).join('\n')
  expect(serverRun).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(serverRun).toContain('scripts/build-artifact-cache.py verify-binding vm-artifacts')
  const verify = jobs['native-vm'].steps.findIndex((step) => step.id === 'vm_inputs')
  expect(verify).toBeGreaterThan(-1)
  const native = readFileSync(new URL('../deploy/native-host-acceptance.sh', import.meta.url), 'utf8')
  expect(native).toContain('install -m 0755 "$RUNNER_TEMP/vm-installed-preview/vm-http" "$hermitbox_native_fixture/vm-http"')
})

test('a fresh runner verifies both VM archives and rewrites the preview URL to loopback', () => {
  const verify = jobs['native-vm'].steps.find((step) => step.id === 'vm_inputs')
  const descriptors = jobs['vm-artifacts']?.steps.find((step) => step.id === 'descriptors')
  if (!verify?.run || !descriptors?.run) throw new Error('Native VM acceptance needs a VM artifact handoff')
  expect(verify.env).toEqual({
    HERMITBOX_VM_RUNTIME_DESCRIPTOR: '${{ needs.bundle.outputs.vm-runtime-descriptor }}',
    HERMITBOX_VM_SOURCES_DESCRIPTOR: '${{ needs.bundle.outputs.vm-sources-descriptor }}',
  })
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-vm-inputs-'))
  try {
    for (const name of ['deploy/vm', 'native-distribution', 'vm-installed-preview', 'vm-source-archive'])
      mkdirSync(join(dir, name), { recursive: true })
    const runtime = 'hermitbox-vm-linux-x64.tar.gz'
    const sources = 'hermitbox-vm-sources.tar.gz'
    const descriptor = (name: string, content: string, baseUrl: string) =>
      JSON.stringify({
        url: `${baseUrl}/${name}`,
        bytes: Buffer.byteLength(content),
        sha256: createHash('sha256').update(content).digest('hex'),
      }, null, 2) + '\n'
    const target = join(dir, 'deploy/vm/vm-bundle.json')
    const releaseBase = 'https://github.com/hermitbox/hermitbox/releases/download/v0.2.11'
    const runtimeJson = descriptor(runtime, 'runtime', releaseBase)
    const previewJson = descriptor(runtime, 'runtime', 'https://127.0.0.1:9877')
    writeFileSync(target, runtimeJson)
    writeFileSync(join(dir, 'vm-sources.json'), descriptor(sources, 'sources', releaseBase))
    const output = join(dir, 'outputs')
    const run = (script: string, overrides: Record<string, string> = {}) =>
      Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', script], {
        cwd: dir,
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, ...overrides },
      })
    const produced = run(descriptors.run)
    expect(produced.exitCode, produced.stderr.toString()).toBe(0)
    const values = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => {
      const separator = line.indexOf('=')
      return [line.slice(0, separator), line.slice(separator + 1)]
    }))
    const transferred = {
      HERMITBOX_VM_RUNTIME_DESCRIPTOR: values['runtime-descriptor'],
      HERMITBOX_VM_SOURCES_DESCRIPTOR: values['sources-descriptor'],
    }
    const files = [
      [join(dir, 'vm-installed-preview', runtime), 'runtime'],
      [join(dir, 'vm-source-archive', sources), 'sources'],
    ]
    for (const [path, contents] of files) writeFileSync(path, contents)
    writeFileSync(target, 'checkout descriptor')
    for (const [path, contents] of files) {
      writeFileSync(path, contents.toUpperCase())
      expect(run(verify.run, transferred).exitCode).not.toBe(0)
      expect(readFileSync(target, 'utf8')).toBe('checkout descriptor')
      expect(readdirSync(join(dir, 'native-distribution'))).toEqual([])
      writeFileSync(path, contents)
    }
    const result = run(verify.run, transferred)
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(previewJson)
    expect(statSync(target).mode & 0o777).toBe(0o444)
    expect(readFileSync(join(dir, 'native-distribution', runtime), 'utf8')).toBe('runtime')
    expect(readFileSync(join(dir, 'native-distribution', sources), 'utf8')).toBe('sources')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('booted runners take their inputs from the bundle job without checking out Git', () => {
  expect(booted.steps.some((step) => step.uses?.startsWith('actions/checkout@'))).toBe(false)
  // `changes` only says whether a change that is only a version skips the bundle's acceptance.
  expect(booted.needs).toEqual(['changes', 'bundle'])
  expect(bundle.outputs?.['booted-inputs-sha256']).toBe('${{ steps.booted_inputs.outputs.sha256 }}')
  expect(unpack?.env?.HERMITBOX_BOOTED_INPUTS_SHA256).toBe('${{ needs.bundle.outputs.booted-inputs-sha256 }}')
  const upload = bundle.steps.find((step) => step.with?.name === 'booted-inputs')
  expect(upload?.with?.path).toBe('${{ runner.temp }}/booted-inputs.tar')
  const download = booted.steps[0]
  expect(download.uses).toStartWith('actions/download-artifact@')
  expect(download.with).toEqual({
    name: 'booted-inputs',
    path: '${{ runner.temp }}/booted-inputs',
    'digest-mismatch': 'error',
  })
  expect(booted.steps[1]).toBe(unpack)
})

test('an offline booted runner accepts the selected tree and refuses changed archive bytes before extraction', () => {
  if (!pack?.run || !unpack?.run)
    throw new Error('Booted acceptance requires a source archive from its producer')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-booted-inputs-'))
  try {
    const source = join(dir, 'source')
    const runner = join(dir, 'runner')
    const downloaded = join(dir, 'booted-inputs', 'booted-inputs.tar')
    mkdirSync(join(source, 'deploy'), { recursive: true })
    mkdirSync(join(source, '.github'))
    mkdirSync(join(dir, 'booted-inputs'))
    mkdirSync(runner)
    const inputs = [
      'host-artifacts.sh',
      'artifact-read.py',
      'booted-acceptance.sh',
      'container-acceptance.sh',
      'local-acceptance.sh',
      'process_oom.py',
      'local-diagnostics.py',
    ].map((name) => `deploy/${name}`)
    inputs.push('.github/engine-versions.json')
    for (const path of inputs) writeFileSync(join(source, path), path, { mode: 0o755 })
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: source, encoding: 'utf8' },
      ).trim()
    git('init', '--quiet')
    git('add', '.')
    git('commit', '--quiet', '-m', 'First tree')
    const env = {
      ...process.env,
      GITHUB_SHA: git('rev-parse', 'HEAD'),
      GITHUB_OUTPUT: join(dir, 'output'),
      RUNNER_TEMP: dir,
    }
    writeFileSync(join(source, inputs[0]), 'later revision')
    git('commit', '--quiet', '-am', 'Second tree')
    writeFileSync(join(source, 'deploy/untracked'), '')
    const run = (script: string, cwd: string, extra: Record<string, string> = {}) =>
      Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', script], { cwd, env: { ...env, ...extra } })
    const packaged = run(pack.run, source)
    expect(packaged.exitCode, packaged.stderr.toString()).toBe(0)
    const output = readFileSync(env.GITHUB_OUTPUT, 'utf8').trim()
    expect(output).toMatch(/^sha256=[0-9a-f]{64}$/)
    const verify = { HERMITBOX_BOOTED_INPUTS_SHA256: output.slice('sha256='.length) }
    const archive = join(dir, 'booted-inputs.tar')
    copyFileSync(archive, downloaded)
    appendFileSync(downloaded, 'changed in transit')
    expect(run(unpack.run, runner, verify).exitCode).not.toBe(0)
    expect(readdirSync(runner)).toEqual([])
    copyFileSync(archive, downloaded)
    const restored = run(unpack.run, runner, verify)
    expect(restored.exitCode, restored.stderr.toString()).toBe(0)
    for (const path of inputs) expect(readFileSync(join(runner, path), 'utf8')).toBe(path)
    expect(statSync(join(runner, inputs[0])).mode & 0o100).toBe(0o100)
    expect(readdirSync(join(runner, 'deploy'))).not.toContain('untracked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
