// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hold the release image's builds to the GHCR registry layer cache: every workflow that builds the
 * repository's Dockerfile does it through buildx with `type=registry` on GHCR (never GitHub's 10 GB
 * cache), on a builder of its own, and only trusted main runs write back. The Dockerfile normalizes
 * workspace versions to 0.0.0 in `deps-manifests` before compiling Rust dependencies so a version
 * bump never invalidates the 400-crate dependency layer.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

type Step = { id?: string; name?: string; run?: string; uses?: string; with?: Record<string, unknown> }
type Job = { steps?: Step[] }
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const workflow = (name: string) =>
  (Bun.YAML.parse(read(`.github/workflows/${name}`)) as { jobs: Record<string, Job> }).jobs

const REGISTRY_PREFIX = 'type=registry,ref=ghcr.io/hermitbox/hermitboxd:'

const builds: {
  file: string
  job: string
  tags: string[]
  writes: boolean
  attested?: boolean
  target?: string
}[] = [
  { file: 'ci-acceptance.yml', job: 'build', tags: ['buildcache-amd64'], writes: true, attested: true },
  { file: 'measure.yml', job: 'e2e', tags: ['buildcache-release-amd64'], writes: false },
  { file: 'measure.yml', job: 'one-box', tags: ['buildcache-release-amd64'], writes: false },
  {
    file: 'any-host.yml',
    job: 'bundle',
    tags: ['buildcache-amd64', 'buildcache-release-amd64'],
    writes: false,
    attested: true,
    target: 'release',
  },
  { file: 'any-host.yml', job: 'arm64', tags: ['buildcache-arm64'], writes: true, target: 'bundle' },
  { file: 'release.yml', job: 'arm64', tags: ['buildcache-release-arm64'], writes: false, attested: true },
  { file: 'release.yml', job: 'x64', tags: ['buildcache-release-amd64'], writes: false, attested: true },
]

for (const build of builds) {
  test(`${build.file} ${build.job} builds the image through GHCR registry cache`, () => {
    const steps = workflow(build.file)[build.job]?.steps ?? []
    const step = steps.find((step) => step.uses?.startsWith('docker/build-push-action@'))
    expect(step, 'build step').toBeDefined()
    const config = step?.with ?? {}
    expect(config.context).toBe('.')
    expect(String(config.load)).toBe('true')
    expect(config.target).toBe(build.target)
    const from = String(config['cache-from'] ?? '')
    expect(from).not.toContain('type=gha')
    if (build.attested) {
      expect(from).toMatch(/^\$\{\{ steps\.release_cache\.outputs\.(build_)?cache_from \}\}$/)
      const resolver = steps.find((s) => s.id === 'release_cache')
      expect(resolver?.run ?? '').toContain('gh attestation verify')
      expect(resolver?.run ?? '').toContain('--source-ref refs/heads/main')
      expect(resolver?.run ?? '').toContain('@$digest')
      for (const tag of build.tags) expect(resolver?.run ?? '').toContain(tag)
    } else {
      expect(from).toContain(REGISTRY_PREFIX)
      for (const tag of build.tags) expect(from).toContain(tag)
    }
    const to = String(config['cache-to'] ?? '')
    expect(to).not.toContain('type=gha')
    if (build.writes) {
      expect(to).toContain(REGISTRY_PREFIX)
      expect(to).toContain('mode=max')
    } else {
      expect(config['cache-to']).toBeUndefined()
    }
    const setup = steps.find((step) => step.uses?.startsWith('docker/setup-buildx-action@'))
    expect(String(setup?.with?.use)).toBe('false')
    expect(config.builder).toBe(`\${{ steps.${setup?.id}.outputs.name }}`)
    expect(String(config.provenance)).toBe('false')
    expect(String(config.sbom)).toBe('false')
  })
}

test('no workflow uses GitHub Actions cache backend (type=gha) for Docker builds', () => {
  for (const file of ['ci-acceptance.yml', 'any-host.yml', 'release.yml', 'ci.yml', 'measure.yml']) {
    expect(read(`.github/workflows/${file}`), file).not.toContain('type=gha')
  }
})

test('every job that attests release artifacts or holds write permissions stays off remote sccache and mutable GHCR tags', () => {
  for (const file of ['ci-acceptance.yml', 'any-host.yml', 'release.yml', 'ci.yml', 'measure.yml', 'engines.yml', 'any-host-vm.yml']) {
    const parsed = Bun.YAML.parse(read(`.github/workflows/${file}`)) as {
      permissions?: Record<string, string>
      jobs: Record<string, Job & { permissions?: Record<string, string> }>
    }
    const topPerms = parsed.permissions ?? {}
    for (const [name, job] of Object.entries(parsed.jobs)) {
      const steps = job.steps ?? []
      const perms = job.permissions ?? topPerms
      const usesSccache = steps.some((step) => step.uses?.includes('rust-build-cache'))
      const writePerms = Object.entries(perms)
        .filter(([key, val]) => val === 'write' && key !== 'id-token')
        .map(([key]) => key)
      if (usesSccache) {
        expect(writePerms, `${file}/${name} uses remote sccache with write permissions`).toEqual([])
      }
      for (const step of steps) {
        const run = String(step.run ?? '')
        if (run.includes('scripts/build-artifact-cache.py fetch')) {
          expect(run, `${file}/${name} build-artifact-cache fetch must verify SLSA attestation`).toContain(
            'gh attestation verify',
          )
          expect(run, `${file}/${name} build-artifact-cache fetch must pin refs/heads/main`).toContain(
            '--source-ref refs/heads/main',
          )
          expect(run, `${file}/${name} build-artifact-cache fetch must pin signer-workflow`).toContain(
            '--signer-workflow',
          )
          expect(run, `${file}/${name} build-artifact-cache fetch must verify binding digests`).toContain(
            'scripts/build-artifact-cache.py verify-binding',
          )
        }
      }
      if (!steps.some((step) => step.uses?.startsWith('actions/attest-build-provenance@'))) continue
      expect(usesSccache, `${file}/${name} must not use remote sccache`).toBe(false)
      for (const step of steps) {
        const from = String(step.with?.['cache-from'] ?? '')
        expect(from, `${file}/${name} must not import mutable cache tag directly`).not.toContain('buildcache-')
      }
    }
  }
})

test('every registry cache tag a build reads is saved by a trusted main build', () => {
  const saved = new Set<string>()
  const attested = new Set<string>()
  for (const file of ['ci-acceptance.yml', 'any-host.yml', 'release.yml', 'ci.yml', 'measure.yml']) {
    for (const job of Object.values(workflow(file))) {
      const steps = job.steps ?? []
      const hasAttestation = steps.some((s) => s.uses?.startsWith('actions/attest-build-provenance@'))
      for (const step of steps) {
        const to = String(step.with?.['cache-to'] ?? '')
        for (const match of to.matchAll(/buildcache-[a-z0-9-]+/g)) {
          saved.add(match[0])
          if (hasAttestation) attested.add(match[0])
        }
        if (to === 'type=inline' && String(step.with?.push) === 'true') {
          const tags = String(step.with?.tags ?? '')
          for (const match of tags.matchAll(/buildcache-[a-z0-9-]+/g)) {
            saved.add(match[0])
            if (hasAttestation) attested.add(match[0])
          }
        }
      }
    }
  }
  for (const build of builds) {
    for (const tag of build.tags) {
      expect(saved.has(tag), tag).toBe(true)
      if (tag.startsWith('buildcache-release-') || build.attested) expect(attested.has(tag), `attested ${tag}`).toBe(true)
    }
  }
})

test('no workflow builds the Dockerfile with plain docker build', () => {
  for (const file of ['ci-acceptance.yml', 'any-host.yml', 'release.yml', 'ci.yml', 'measure.yml']) {
    const plain = read(`.github/workflows/${file}`)
      .split('\n')
      .filter((line) => /\bdocker build\b/.test(line) && !/ -f /.test(line) && /\s\.$/.test(line.trim()))
    expect(plain, file).toEqual([])
  }
})

test('the dependencies compile from version-normalized manifests before the real sources arrive', () => {
  const dockerfile = read('Dockerfile')
  const stages = dockerfile.split(/^FROM /m).slice(1)
  const depsStage = stages.find((stage) => stage.split('\n', 1)[0].endsWith(' AS deps-manifests')) ?? ''
  expect(depsStage).toContain('0.0.0')
  const manifest = Bun.TOML.parse(read('Cargo.toml')) as { workspace: { members: string[] } }
  expect(depsStage).toContain('COPY Cargo.toml Cargo.lock ./')
  for (const member of manifest.workspace.members) {
    expect(depsStage).toContain(`COPY ${member}/Cargo.toml ${member}/Cargo.toml`)
  }

  const build = stages.find((stage) => stage.split('\n', 1)[0].endsWith(' AS build')) ?? ''
  const lines = build.split('\n')
  const cargo = lines.findIndex((line) => line.includes('cargo build --locked --release'))
  const compile = lines.findLastIndex((line, index) => index <= cargo && line.startsWith('RUN '))
  const dependencies = lines.slice(compile).join('\n').split(/^COPY /m)[0]
  expect(dependencies).toContain('cargo build --locked --release')
  // Nothing of the stand-ins survives for the real build to take as already compiled.
  expect(dependencies).toContain('cargo clean --locked --release --package hermitboxd --package hermitbox-agent')
  const copied = lines.slice(0, compile).filter((line) => line.startsWith('COPY '))
  expect(copied).toEqual([
    'COPY --from=deps-manifests /manifests/Cargo.toml /manifests/Cargo.lock ./',
    ...manifest.workspace.members.map((member) => `COPY --from=deps-manifests /manifests/${member}/Cargo.toml ${member}/Cargo.toml`),
  ])
  // Real manifests and sources arrive after the cached dependency layer.
  const sources = lines.indexOf('COPY src src')
  expect(sources).toBeGreaterThan(cargo)
  expect(lines.slice(sources).join('\n')).toContain('RUN cargo build --locked --release')
})
