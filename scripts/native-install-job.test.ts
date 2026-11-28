// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Check which jobs wait for the signed bundle and exercise the native acceptance image handoff.
 * The hosted workflow runs the installation and SDK checks against the bundle.
 */
import { expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
type Job = { needs?: string | string[]; outputs?: Record<string, string>; steps: Step[] }
const { jobs } = Bun.YAML.parse(
  await Bun.file(new URL('../.github/workflows/any-host.yml', import.meta.url)).text(),
) as { jobs: Record<string, Job> }

test('the signed bundle releases the leaf runners while native install acceptance runs independently', () => {
  const native = jobs['native-install']
  expect(native).toBeDefined()
  expect(native.needs).toContain('bundle')
  for (const name of ['containers', 'booted', 'user-engine', 'server']) expect(jobs[name].needs).toBe('bundle')
  const commands = native.steps.map((step) => step.run).join('\n')
  const producer = jobs.bundle.steps.map((step) => step.run).join('\n')
  for (const script of ['deploy/native-host-acceptance.sh', 'native-container-acceptance.sh', 'deploy/bundle-smoke.sh']) {
    expect(commands).toContain(script)
    expect(producer).not.toContain(script)
  }
  const names = native.steps.map((step) => step.with?.name)
  for (const name of ['process-tool-runtime', 'vm-installed-preview', 'vm-source-archive', 'installed-native-tools'])
    expect(names).toContain(name)
  expect(commands).toContain('bash deploy/host-artifacts.sh')
  expect(commands).toContain('sha256sum -c host-parts/TRANSPORT.sha256')
  expect(commands).toContain('sha256sum -c SHA256SUMS')
  const upload = jobs.bundle.steps.find((step) => step.with?.name === 'native-acceptance-image')
  const download = native.steps.find((step) => step.with?.name === 'native-acceptance-image')
  expect(upload?.with?.['if-no-files-found']).toBe('error')
  expect(download?.with?.['digest-mismatch']).toBe('error')
})

test('native acceptance loads only the image archive the producer exported', () => {
  const save = jobs.bundle.steps.find((step) => step.id === 'save_image')
  const load = jobs['native-install']?.steps.find((step) => step.id === 'load_image')
  if (!save?.run || !load?.run) throw new Error('Native acceptance needs the bundle image from its producer')
  expect(load.env?.HERMITBOX_IMAGE_SHA256).toBe('${{ needs.bundle.outputs.image-sha256 }}')
  expect(jobs.bundle.outputs?.['image-sha256']).toBe('${{ steps.save_image.outputs.sha256 }}')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-native-image-'))
  try {
    const docker = join(dir, 'docker')
    writeFileSync(docker, [
      '#!/bin/sh', 'set -eu', 'case "$1" in',
      '  save) test "$2" = hermitbox-host-bundle && cat "$RUNNER_TEMP/source" && exit "${SAVE_STATUS:-0}" ;;',
      '  load) cat > "$RUNNER_TEMP/loaded" ;;',
      '  *) exit 2 ;;', 'esac', '',
    ].join('\n'), { mode: 0o755 })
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
