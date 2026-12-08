// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise release eligibility before checkout using synthetic event and Actions API responses. */
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = {
  id?: string
  name?: string
  run?: string
  uses?: string
  env?: Record<string, string>
  with?: { ref?: string; 'subject-name'?: string; 'subject-digest'?: string; 'push-to-registry'?: boolean }
}
type Job = {
  if: string
  needs?: string | string[]
  env?: Record<string, string>
  environment?: string
  permissions?: Record<string, string>
  outputs?: Record<string, string>
  steps: Step[]
}
const workflow = Bun.YAML.parse(
  await Bun.file(new URL('../.github/workflows/release.yml', import.meta.url)).text(),
)
const jobs: Record<string, Job> = workflow.jobs
const repository = { full_name: 'fixture/project' }
const selected = 'a'.repeat(40)
const previous = 'b'.repeat(40)
const green = {
  path: '.github/workflows/ci.yml',
  event: 'push',
  head_branch: 'main',
  head_sha: selected,
  status: 'completed',
  conclusion: 'success',
  repository,
  head_repository: repository,
}
const readText = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const checkout = (step: Step) => step.uses?.startsWith('actions/checkout@')
const version = jobs.version
const proof = version.steps.slice(0, version.steps.findIndex(checkout)).find((step) => step.id === 'proof')

function check(
  event: 'workflow_dispatch' | 'workflow_run',
  runs: Array<Record<string, unknown>>,
  ref = 'refs/heads/main',
  channelInput = '',
) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-check-'))
  try {
    const output = join(dir, 'output')
    const calls = join(dir, 'calls')
    const payload = join(dir, 'event.json')
    writeFileSync(output, '')
    writeFileSync(calls, '')
    writeFileSync(payload, JSON.stringify(event === 'workflow_run' ? { workflow_run: runs[0] } : { ref }))
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\nprintf "%s\\n" "$RUNS"\n', {
      mode: 0o700,
    })
    // With no eligible-commit check before checkout the runner proceeds with a successful empty step.
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', proof?.run ?? ''], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        CALLS: calls,
        RUNS: JSON.stringify({ workflow_runs: runs }),
        GITHUB_EVENT_NAME: event,
        GITHUB_EVENT_PATH: payload,
        GITHUB_REF: ref,
        GITHUB_SHA: event === 'workflow_dispatch' ? selected : previous,
        GITHUB_REPOSITORY: repository.full_name,
        GITHUB_OUTPUT: output,
        CHANNEL_INPUT: channelInput,
      },
    })
    return {
      status: run.exitCode,
      output: readFileSync(output, 'utf8').trim(),
      args: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('manual release refuses a branch or tag outside main before checkout', () => {
  for (const ref of ['refs/heads/preview', 'refs/tags/main']) {
    const result = check('workflow_dispatch', [green], ref)
    expect(result.status, ref).not.toBe(0)
    expect(result.output).toBe('')
  }
})

test('manual release refuses absent, stale or ineligible CI evidence', () => {
  const candidates = [
    [],
    [{ ...green, head_sha: previous }],
    [{ ...green, conclusion: 'failure' }, green],
    [{ ...green, status: 'in_progress' }],
    [{ ...green, event: 'pull_request' }],
    [{ ...green, head_branch: 'preview' }],
    [{ ...green, path: '.github/workflows/docs.yml' }],
    [{ ...green, repository: { full_name: 'another/project' } }],
    [{ ...green, head_repository: { full_name: 'another/project' } }],
  ]
  for (const runs of candidates) {
    const result = check('workflow_dispatch', runs)
    expect(result.status, JSON.stringify(runs)).not.toBe(0)
    expect(result.output).toBe('')
  }
})

test('manual release selects the exact commit with successful main push CI', () => {
  const result = check('workflow_dispatch', [green])
  expect(result.status).toBe(0)
  expect(result.output).toBe(`sha=${selected}\nchannel=release`)
  expect(result.args).toContain(`repos/${repository.full_name}/actions/workflows/ci.yml/runs`)
  for (const filter of ['branch=main', 'event=push', `head_sha=${selected}`])
    expect(result.args).toContain(filter)
})

test('automatic release selects the successful triggering CI commit', () => {
  expect(workflow.on.workflow_run).toEqual({
    workflows: ['CI', 'Nightly'],
    branches: ['main'],
    types: ['completed'],
  })
  const result = check('workflow_run', [green])
  expect(result.status).toBe(0)
  expect(result.output).toBe(`sha=${selected}\nchannel=release`)
  expect(result.args).toEqual([])
  for (const wrong of [
    { conclusion: 'failure' },
    { event: 'workflow_dispatch' },
    { path: '.github/workflows/docs.yml' },
    { head_branch: 'preview' },
    { head_repository: { full_name: 'another/project' } },
  ]) {
    const rejected = check('workflow_run', [{ ...green, ...wrong }])
    expect(rejected.status).not.toBe(0)
    expect(rejected.output).toBe('')
  }
})

test('signing and publication take their checkout and tag target from the verified commit', () => {
  expect(version.permissions).toEqual({ actions: 'read', contents: 'read' })
  expect(version.environment).toBeUndefined()
  expect(version.steps.find(checkout)?.with?.ref).toBe('${{ steps.proof.outputs.sha }}')
  expect(version.outputs?.sha).toBe('${{ steps.proof.outputs.sha }}')
  const signingJobs = Object.entries(jobs).filter(([, job]) => job.environment === 'release')
  expect(signingJobs.map(([name]) => name)).toEqual(expect.arrayContaining(['arm64', 'release']))
  for (const [name, job] of signingJobs) {
    expect([job.needs].flat(), name).toContain('version')
    expect(job.if, name).toContain("github.ref == 'refs/heads/main'")
    expect(job.if, name).toContain("needs.version.outputs.new == 'true'")
    expect(job.if, name).toContain("needs.version.outputs.sha != ''")
    expect(job.steps.find(checkout)?.with?.ref, name).toBe('${{ env.SHA }}')
    expect(job.env?.SHA, name).toBe('${{ needs.version.outputs.sha }}')
  }
  expect(jobs.release.steps.find((step) => step.run?.includes('gh release create'))?.run).toContain(
    '--target "$SHA"',
  )
})

const attests = (step: Step) => step.uses?.startsWith('actions/attest-build-provenance@')

test('the release is published before, and without waiting for, the template images', () => {
  const release = jobs.release.steps
  const publish = release.findIndex((step) => step.run?.includes('gh release create'))
  expect(publish).toBe(release.length - 1)
  // The release job builds no template image; process and VM tools are release files.
  for (const step of release)
    expect(step.run ?? '', step.name).not.toMatch(/templates\/(?!process-tools|vm-tools)|rivet\/template/)
  const templates = jobs.templates
  expect([templates.needs].flat()).toEqual(['version', 'release'])
  expect(templates.if).toBe(jobs.release.if)
  // No signing key: the templates are not built in the release environment.
  expect(templates.environment).toBeUndefined()
  expect(templates.permissions).toEqual({
    contents: 'read',
    packages: 'write',
    'id-token': 'write',
    attestations: 'write',
  })
  expect(templates.env?.SHA).toBe('${{ needs.version.outputs.sha }}')
  expect(templates.env?.version).toBe('${{ needs.version.outputs.version }}')
  expect(templates.steps.find(checkout)?.with?.ref).toBe('${{ env.SHA }}')
  // The second checkout is the workflow's own commit, for its fetcher.
  expect(templates.steps.filter(checkout).at(1)?.with?.path).toBe('tooling')
})

test('the template job fetches its inputs as CI does, then attests every image it pushes', () => {
  const steps = jobs.templates.steps
  const fetch = 'python3 templates/native-tools/inputs.py templates/native-tools/cache'
  const acceptance = readText('.github/workflows/ci-acceptance.yml')
  expect(acceptance).toContain(fetch)
  expect(acceptance).not.toContain('native-tools/artifacts.json')
  const fetched = steps.findIndex((step) => step.run?.trim() === fetch.replace('python3 ', 'python3 tooling/'))
  const built = steps.findIndex((step) => /^\s*publish /m.test(step.run ?? ''))
  expect(fetched).toBeGreaterThan(steps.findIndex(checkout))
  expect(built).toBeGreaterThan(fetched)
  const build = steps[built]
  const published = [...(build.run ?? '').matchAll(/^\s*publish (\w+) (hermitbox-[a-z-]+) /gm)].map(
    ([, output, image]) => ({ output, image }),
  )
  expect(published.map(({ image }) => image)).toEqual([
    'hermitbox-sandbox-agent',
    'hermitbox-python-interpreter',
    'hermitbox-node-interpreter',
    'hermitbox-tools',
    'hermitbox-desktop',
    'hermitbox-browser',
    'hermitbox-browser-kitesurf',
  ])
  // Every image at the release's version; the one build is publish's, which pushes and records it.
  expect(build.run).toContain('image="$REGISTRY/$2:$version"')
  expect(build.run?.match(/docker build /g)).toHaveLength(1)
  expect(build.run).toContain('docker push -q "$image"')
  expect(build.run).toContain('echo "$output=$digest" >> "$GITHUB_OUTPUT"')
  expect(jobs.templates.env?.REGISTRY).toBe('ghcr.io/hermitbox')
  const attested = steps.slice(built + 1).filter(attests)
  expect(attested.map((step) => step.with)).toEqual(
    published.map(({ output, image }) => ({
      'subject-name': `\${{ env.REGISTRY }}/${image}`,
      'subject-digest': `\${{ steps.${build.id}.outputs.${output} }}`,
      'push-to-registry': true,
    })),
  )
})

function versionStep(commits: string[], released = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-version-'))
  try {
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
    }
    git('init', '-q')
    for (const version of commits) {
      writeFileSync(join(dir, 'Cargo.toml'), `[workspace.package]\nversion = "${version}"\n`)
      git('add', 'Cargo.toml')
      git('commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', version)
    }
    const output = join(dir, 'output')
    writeFileSync(output, '')
    // No origin, and gh answers whether the version has a GitHub release.
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexit ${released ? 0 : 1}\n`, { mode: 0o700 })
    const step = version.steps.find((s) => s.id === 'version')
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step?.run ?? 'exit 1'], {
      cwd: dir,
      env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_OUTPUT: output },
    })
    expect(run.exitCode).toBe(0)
    return readFileSync(output, 'utf8').trim().split('\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('only a commit that raises the version over its parent is a release', () => {
  expect(versionStep(['0.1.0'])).toContain('new=false')
  expect(versionStep(['0.1.0', '0.1.0'])).toContain('new=false')
  expect(versionStep(['0.1.0', '0.2.0'])).toEqual([
    'version=0.2.0',
    'python_version=0.2.0',
    'new=true',
  ])
})

test('a dispatch publishes a published release to the registries alone', () => {
  expect(versionStep(['0.1.0', '0.2.0'], true)).toEqual([
    'version=0.2.0',
    'python_version=0.2.0',
    'new=false',
    'published=true',
  ])
  expect(versionStep(['0.1.0', '0.1.0'], true)).toEqual([
    'version=0.1.0',
    'python_version=0.1.0',
    'new=false',
  ])
  const registries = jobs.registries
  expect(registries.if).toContain("needs.release.result == 'success'")
  expect(registries.if).toContain("github.event_name == 'workflow_dispatch' && needs.version.outputs.published == 'true'")
  expect(jobs.release.if).not.toContain('published')
  expect(jobs.templates.if).not.toContain('published')
})

test('npm publishes local paths, never a name it could read as a GitHub repository', () => {
  const publishes = jobs.registries.steps
    .flatMap((step) => step.run?.split('\n') ?? [])
    .filter((line) => / publish /.test(line) && line.includes('npm'))
  expect(publishes.length).toBeGreaterThan(0)
  for (const line of publishes) expect(line).toMatch(/ publish "?\.\//)
})

test('arm64 and x64 build in parallel, verify attested R2 build cache, and require a recent green Nightly', () => {
  expect(jobs.nightly).toBeDefined()
  expect([jobs.nightly.needs].flat()).toEqual(['version'])
  expect(jobs.nightly.steps.find(checkout)?.with?.ref).toBeUndefined()
  expect(
    jobs.nightly.steps.some((step) => step.run?.includes('scripts/check-release-nightly.py --sha "$SHA"')),
  ).toBe(true)
  expect([jobs.arm64.needs].flat().sort()).toEqual(['nightly', 'version'])
  expect([jobs.x64.needs].flat().sort()).toEqual(['nightly', 'version'])
  expect([jobs.release.needs].flat().sort()).toEqual(['arm64', 'nightly', 'version', 'x64'])
  const arm64Runs = jobs.arm64.steps.map((step) => step.run ?? '').join('\n')
  const x64Runs = jobs.x64.steps.map((step) => step.run ?? '').join('\n')
  const releaseRuns = jobs.release.steps.map((step) => step.run ?? '').join('\n')
  // Release image builds never import a mutable GHCR tag directly; they verify SLSA provenance on
  // the resolved digest and import the immutable @sha256:... reference (or build cache-free).
  for (const [name, job] of [
    ['arm64', jobs.arm64],
    ['x64', jobs.x64],
  ] as const) {
    const build = job.steps.find((step) => step.name === 'Build the release image')
    expect((build?.with as Record<string, string> | undefined)?.['cache-from'], name).toBe(
      '${{ steps.release_cache.outputs.cache_from }}',
    )
    expect((build?.with as Record<string, string> | undefined)?.['cache-to'], name).toBeUndefined()
  }
  expect(arm64Runs).toContain('gh attestation verify "oci://$IMAGE@$digest"')
  expect(arm64Runs).toContain('--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/release.yml"')
  expect(arm64Runs).toContain('--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/any-host.yml"')
  expect(arm64Runs).toContain('cache_from="type=registry,ref=$IMAGE@$digest"')
  expect(x64Runs).toContain('gh attestation verify "oci://$IMAGE@$digest"')
  expect(x64Runs).toContain('--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/ci-acceptance.yml"')
  expect(x64Runs).toContain('cache_from="type=registry,ref=$IMAGE@$digest"')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py fetch process-tools')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py fetch process-tools-sources')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(x64Runs).toContain('gh attestation verify')
  expect(x64Runs).toContain('--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/any-host.yml"')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py verify-binding')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py stamp-archive')
  expect(x64Runs).toContain('deploy/process-tools/process-tools.json')
  expect(x64Runs).toContain('deploy/vm/vm-bundle.json')
  expect(x64Runs).toContain('stage="$RUNNER_TEMP/release-x64-stage"')
  const x64Upload = jobs.x64.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'))
  expect((x64Upload?.with as { path?: string } | undefined)?.path).toBe('${{ runner.temp }}/release-x64-stage')
  expect(jobs.arm64.outputs?.digest).toBe('${{ steps.push.outputs.digest }}')
  expect(jobs.x64.outputs?.digest).toBe('${{ steps.push.outputs.digest }}')
  expect(releaseRuns).toContain('docker buildx imagetools create -t "$name:$version" "$IMAGE@$AMD64_DIGEST" "$IMAGE@$ARM64_DIGEST"')
  expect(releaseRuns).not.toContain('"$IMAGE:$version-linux-amd64"')
  expect(releaseRuns).not.toContain('"$IMAGE:$version-linux-arm64"')
  expect(releaseRuns).toContain('scripts/build-artifact-cache.py fetch process-tools')
  expect(releaseRuns).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(releaseRuns).toContain('gh attestation verify')
  expect(releaseRuns).toContain('scripts/build-artifact-cache.py verify-binding')
})

function runNightlyCheck(
  event: 'workflow_dispatch' | 'workflow_run',
  urgentInput: string,
  checkExitCode: number,
  channel = '',
) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-nightly-'))
  try {
    const output = join(dir, 'output')
    const summary = join(dir, 'summary')
    const calls = join(dir, 'calls')
    writeFileSync(output, '')
    writeFileSync(summary, '')
    writeFileSync(calls, '')
    writeFileSync(
      join(dir, 'python3'),
      '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\nexit "$CHECK_EXIT_CODE"\n',
      { mode: 0o700 },
    )
    const step = jobs.nightly.steps.find((s) => s.id === 'check')
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step?.run ?? 'exit 1'], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        CALLS: calls,
        CHECK_EXIT_CODE: String(checkExitCode),
        GITHUB_EVENT_NAME: event,
        URGENT_INPUT: urgentInput,
        CHANNEL: channel,
        SHA: selected,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    })
    return {
      status: run.exitCode,
      output: readFileSync(output, 'utf8').trim(),
      summary: readFileSync(summary, 'utf8').trim(),
      calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runPublish(
  event: 'workflow_dispatch' | 'workflow_run',
  nightlySkipped: string,
  urgentInput: string,
  channel = '',
) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-publish-'))
  try {
    const summary = join(dir, 'summary')
    const calls = join(dir, 'calls')
    mkdirSync(join(dir, 'dist'))
    writeFileSync(join(dir, 'dist', 'hermitboxd'), 'binary')
    writeFileSync(summary, '')
    writeFileSync(calls, '')
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\n', { mode: 0o700 })
    const step = jobs.release.steps.find((s) => s.run?.includes('gh release create'))
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step?.run ?? 'exit 1'], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        CALLS: calls,
        GITHUB_EVENT_NAME: event,
        NIGHTLY_SKIPPED: nightlySkipped,
        URGENT_INPUT: urgentInput,
        CHANNEL: channel,
        GITHUB_REPOSITORY: repository.full_name,
        GITHUB_STEP_SUMMARY: summary,
        IMAGE: 'ghcr.io/hermitbox/hermitboxd',
        SHA: selected,
        version: channel === 'nightly' ? '0.3.5-nightly.20261208.1' : '0.2.12',
        digest: `sha256:${'c'.repeat(64)}`,
      },
    })
    return {
      status: run.exitCode,
      notes: readFileSync(join(dir, 'notes.md'), 'utf8'),
      summary: readFileSync(summary, 'utf8').trim(),
      calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('urgent workflow_dispatch input is the only way around the Nightly check and records it plainly', () => {
  const urgent = workflow.on.workflow_dispatch.inputs.urgent
  expect(urgent.type).toBe('boolean')
  expect(urgent.required).toBe(false)
  expect(urgent.default).toBe(false)

  // Every release runs nightly and gates arm64, x64 and release on it; version checks never read urgent.
  expect(jobs.nightly.if).toBe(
    "github.ref == 'refs/heads/main' && needs.version.outputs.new == 'true' && needs.version.outputs.sha != ''",
  )
  expect(jobs.nightly.outputs?.skipped).toBe('${{ steps.check.outputs.skipped }}')
  expect(jobs.nightly.steps.find((s) => s.id === 'check')?.env?.URGENT_INPUT).toBe('${{ inputs.urgent }}')
  for (const name of ['arm64', 'x64', 'release']) {
    expect([jobs[name].needs].flat(), name).toContain('nightly')
    expect(jobs[name].if, name).not.toContain('always()')
    expect(jobs[name].if, name).not.toContain('urgent')
  }
  for (const step of jobs.version.steps) {
    expect(step.run ?? '', step.name).not.toContain('urgent')
    expect(JSON.stringify(step.env ?? {}), step.name).not.toContain('urgent')
  }
  expect(readText('scripts/check-release-nightly.py')).not.toContain('urgent')

  const publish = jobs.release.steps.find((s) => s.run?.includes('gh release create'))
  expect(publish?.env?.NIGHTLY_SKIPPED).toBe('${{ needs.nightly.outputs.skipped }}')
  expect(publish?.env?.URGENT_INPUT).toBe('${{ inputs.urgent }}')

  // Automatic workflow_run can never skip Nightly, even if URGENT_INPUT were set.
  for (const value of ['', 'false', 'true']) {
    const failed = runNightlyCheck('workflow_run', value, 1)
    expect(failed.status, `workflow_run/${value}`).not.toBe(0)
    expect(failed.calls, `workflow_run/${value}`).toEqual(['scripts/check-release-nightly.py', '--sha', selected])
    expect(failed.summary, `workflow_run/${value}`).toBe('')
    expect(failed.output, `workflow_run/${value}`).toBe('')
  }
  const autoOk = runNightlyCheck('workflow_run', '', 0)
  expect(autoOk.status).toBe(0)
  expect(autoOk.output).toBe('skipped=false')
  expect(autoOk.summary).toBe('')

  // Manual workflow_dispatch without urgent=true still enforces Nightly.
  for (const value of ['', 'false', '1', 'TRUE', 'yes']) {
    const failed = runNightlyCheck('workflow_dispatch', value, 1)
    expect(failed.status, `dispatch/${value}`).not.toBe(0)
    expect(failed.calls, `dispatch/${value}`).toEqual(['scripts/check-release-nightly.py', '--sha', selected])
    expect(failed.summary, `dispatch/${value}`).toBe('')
  }
  const dispatchNormal = runNightlyCheck('workflow_dispatch', 'false', 0)
  expect(dispatchNormal.status).toBe(0)
  expect(dispatchNormal.output).toBe('skipped=false')
  expect(dispatchNormal.summary).toBe('')

  // Manual workflow_dispatch with urgent=true skips Nightly and says so plainly in the run summary.
  const dispatchUrgent = runNightlyCheck('workflow_dispatch', 'true', 1)
  expect(dispatchUrgent.status).toBe(0)
  expect(dispatchUrgent.calls).toEqual([])
  expect(dispatchUrgent.output).toBe('skipped=true')
  expect(dispatchUrgent.summary).toMatch(/urgent release/i)
  expect(dispatchUrgent.summary).toMatch(/skipped.*nightly/i)

  // Publish records the urgent bypass in both the release notes and the run summary, and omits it normally.
  for (const [event, urgentValue] of [
    ['workflow_run', ''],
    ['workflow_dispatch', 'false'],
  ] as const) {
    const normal = runPublish(event, 'false', urgentValue)
    expect(normal.status, event).toBe(0)
    expect(normal.calls, event).toContain('create')
    expect(normal.notes, event).not.toMatch(/urgent|nightly/i)
    expect(normal.summary, event).toBe('')
  }

  const urgentPublish = runPublish('workflow_dispatch', 'true', 'true')
  expect(urgentPublish.status).toBe(0)
  expect(urgentPublish.calls).toContain('create')
  expect(urgentPublish.notes).toMatch(/urgent release/i)
  expect(urgentPublish.notes).toMatch(/nightly/i)
  expect(urgentPublish.summary).toMatch(/urgent release/i)
  expect(urgentPublish.summary).toMatch(/nightly/i)

  // Publish refuses any inconsistent or missing nightly state before creating a release.
  for (const [event, skipped, urgentValue] of [
    ['workflow_run', 'true', 'true'],
    ['workflow_dispatch', 'true', 'false'],
    ['workflow_dispatch', '', 'false'],
    ['workflow_run', '', ''],
  ] as const) {
    const refused = runPublish(event, skipped, urgentValue)
    expect(refused.status, `${event}/${skipped}/${urgentValue}`).not.toBe(0)
    expect(refused.calls, `${event}/${skipped}/${urgentValue}`).toEqual([])
  }
})

test('nightly workflow_run and dispatch select channel=nightly, skip crates.io, and keep production defaults', () => {
  const nightlyRun = {
    ...green,
    path: '.github/workflows/nightly.yml',
    event: 'schedule',
  }
  const autoSchedule = check('workflow_run', [nightlyRun])
  expect(autoSchedule.status).toBe(0)
  expect(autoSchedule.output).toBe(`sha=${selected}\nchannel=nightly`)

  const autoDispatch = check('workflow_run', [{ ...nightlyRun, event: 'workflow_dispatch' }])
  expect(autoDispatch.status).toBe(0)
  expect(autoDispatch.output).toBe(`sha=${selected}\nchannel=nightly`)

  for (const wrong of [
    { event: 'push' },
    { event: 'pull_request' },
    { conclusion: 'failure' },
    { head_branch: 'preview' },
    { head_repository: { full_name: 'another/project' } },
  ]) {
    const rejected = check('workflow_run', [{ ...nightlyRun, ...wrong }])
    expect(rejected.status, JSON.stringify(wrong)).not.toBe(0)
    expect(rejected.output).toBe('')
  }

  const manual = check('workflow_dispatch', [nightlyRun], 'refs/heads/main', 'nightly')
  expect(manual.status).toBe(0)
  expect(manual.output).toBe(`sha=${selected}\nchannel=nightly`)
  expect(manual.args).toContain(`repos/${repository.full_name}/actions/workflows/nightly.yml/runs`)

  const invalidChannel = check('workflow_dispatch', [nightlyRun], 'refs/heads/main', 'beta')
  expect(invalidChannel.status).not.toBe(0)
  expect(invalidChannel.output).toBe('')

  const nightlyGate = runNightlyCheck('workflow_run', '', 1, 'nightly')
  expect(nightlyGate.status).toBe(0)
  expect(nightlyGate.calls).toEqual([])
  expect(nightlyGate.output).toBe('skipped=false')

  const pre = runPublish('workflow_run', 'false', '', 'nightly')
  expect(pre.status).toBe(0)
  expect(pre.calls).toContain('--prerelease')
  expect(pre.calls).toContain('--latest=false')
  expect(pre.calls).not.toContain('--latest')

  const relRuns = jobs.release.steps.map((s) => s.run ?? '').join('\n')
  expect(relRuns).toContain('docker buildx imagetools create -t "$name:nightly"')
  expect(relRuns).toContain('scripts/nightly-version.py stamp "$version"')

  const tplRuns = jobs.templates.steps.map((s) => s.run ?? '').join('\n')
  expect(tplRuns).toContain('local output=$1 name=$2')
  expect(tplRuns).toContain('docker tag "$image" "$REGISTRY/$name:nightly"')

  const docsRuns = jobs.docs.steps.map((s) => s.run ?? '').join('\n')
  expect(docsRuns).toContain('tooling/infra/docs/releases.sh --nightly "$SHA" site/dist')
  expect(docsRuns).toContain('--var "DEFAULT_VERSION:$NEWEST_VERSION"')
  expect(docsRuns).toContain('nightly/ nightly/llms.txt')

  const regRuns = jobs.registries.steps.map((s) => s.run ?? '').join('\n')
  expect(regRuns).toContain('tag_args=(--tag nightly)')
  expect(regRuns).toContain('hermitbox-$python_version-py3-none-any.whl')
  for (const step of jobs.registries.steps.filter((s) => (s.name ?? '').toLowerCase().includes('crates.io') || (s.run ?? '').includes('crates'))) {
    expect(step.if, step.name).toContain("needs.version.outputs.channel != 'nightly'")
  }
})
