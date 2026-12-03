// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise release eligibility before checkout using synthetic event and Actions API responses. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = {
  id?: string
  name?: string
  run?: string
  uses?: string
  with?: { ref?: string; 'subject-name'?: string; 'subject-digest'?: string; 'push-to-registry'?: boolean }
}
type Job = {
  if: string
  needs?: string | string[]
  env?: Record<string, string>
  environment?: string
  permissions?: Record<string, string>
  outputs?: { sha?: string }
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

function check(event: 'workflow_dispatch' | 'workflow_run', runs: (typeof green)[], ref = 'refs/heads/main') {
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
  expect(result.output).toBe(`sha=${selected}`)
  expect(result.args).toContain(`repos/${repository.full_name}/actions/workflows/ci.yml/runs`)
  for (const filter of ['branch=main', 'event=push', `head_sha=${selected}`])
    expect(result.args).toContain(filter)
})

test('automatic release selects the successful triggering CI commit', () => {
  expect(workflow.on.workflow_run).toEqual({ workflows: ['CI'], branches: ['main'], types: ['completed'] })
  const result = check('workflow_run', [green])
  expect(result.status).toBe(0)
  expect(result.output).toBe(`sha=${selected}`)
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
  expect(versionStep(['0.1.0', '0.2.0'])).toEqual(['version=0.2.0', 'new=true'])
})

test('a dispatch publishes a published release to the registries alone', () => {
  expect(versionStep(['0.1.0', '0.2.0'], true)).toEqual(['version=0.2.0', 'new=false', 'published=true'])
  expect(versionStep(['0.1.0', '0.1.0'], true)).toEqual(['version=0.1.0', 'new=false'])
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
  expect([jobs.release.needs].flat().sort()).toEqual(['arm64', 'version', 'x64'])
  const x64Runs = jobs.x64.steps.map((step) => step.run ?? '').join('\n')
  const releaseRuns = jobs.release.steps.map((step) => step.run ?? '').join('\n')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py fetch process-tools')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(x64Runs).toContain('gh attestation verify')
  expect(x64Runs).toContain('--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/any-host.yml"')
  expect(x64Runs).toContain('scripts/build-artifact-cache.py verify-binding')
  expect(x64Runs).toContain('stage="$RUNNER_TEMP/release-x64-stage"')
  const x64Upload = jobs.x64.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'))
  expect((x64Upload?.with as { path?: string } | undefined)?.path).toBe('${{ runner.temp }}/release-x64-stage')
  expect(releaseRuns).toContain('scripts/build-artifact-cache.py fetch process-tools')
  expect(releaseRuns).toContain('scripts/build-artifact-cache.py fetch vm-artifacts')
  expect(releaseRuns).toContain('gh attestation verify')
  expect(releaseRuns).toContain('scripts/build-artifact-cache.py verify-binding')
})

