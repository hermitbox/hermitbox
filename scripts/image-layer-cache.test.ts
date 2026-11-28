// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hold the release image's builds to the layer cache: every workflow that builds the repository's
 * Dockerfile does it through buildx with GitHub's cache backend, on a builder of its own, and only
 * main's pushes save a cache. The Dockerfile compiles the Rust dependencies from
 * the manifests alone, before the sources, so that layer outlives a change to them. Not for what
 * the image holds or how the workflows use it afterwards.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

type Step = { id?: string; name?: string; run?: string; uses?: string; with?: Record<string, unknown> }
type Job = { steps?: Step[] }
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const workflow = (name: string) =>
  (Bun.YAML.parse(read(`.github/workflows/${name}`)) as { jobs: Record<string, Job> }).jobs

const mainPush = (scope: string) =>
  `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'type=gha,scope=${scope},mode=max,ignore-error=true' || '' }}`

// Each build of the Dockerfile: its workflow and job, what it reads, and what it saves.
const builds: { file: string; job: string; from: string[]; to?: string; target?: string }[] = [
  { file: 'ci-acceptance.yml', job: 'build', from: ['hermitbox-release-amd64'], to: mainPush('hermitbox-release-amd64') },
  { file: 'measure.yml', job: 'e2e', from: ['hermitbox-release-amd64'] },
  { file: 'measure.yml', job: 'one-box', from: ['hermitbox-release-amd64'] },
  { file: 'ci.yml', job: 'image', from: ['hermitbox-host-bundle-arm64'] },
  {
    file: 'any-host.yml',
    job: 'bundle',
    from: ['hermitbox-host-programs-amd64', 'hermitbox-release-amd64'],
    target: 'bundle',
  },
  {
    file: 'any-host.yml',
    job: 'arm64',
    from: ['hermitbox-host-bundle-arm64'],
    to: mainPush('hermitbox-host-bundle-arm64'),
    target: 'bundle',
  },
  // The release builds a commit main's push already built and saved, so it only reads.
  { file: 'release.yml', job: 'arm64', from: ['hermitbox-host-bundle-arm64'] },
  { file: 'release.yml', job: 'release', from: ['hermitbox-release-amd64'] },
]

const scopes = (value: unknown) =>
  String(value ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.match(/^type=gha,scope=([a-z0-9-]+)$/)?.[1] ?? `unparsed: ${line}`)

for (const build of builds) {
  test(`${build.file} ${build.job} builds the image through the layer cache`, () => {
    const steps = workflow(build.file)[build.job]?.steps ?? []
    const step = steps.find((step) => step.uses?.startsWith('docker/build-push-action@'))
    expect(step, 'build step').toBeDefined()
    const config = step?.with ?? {}
    expect(config.context).toBe('.')
    expect(String(config.load)).toBe('true')
    expect(config.target).toBe(build.target)
    expect(scopes(config['cache-from'])).toEqual(build.from)
    expect(config['cache-to']).toBe(build.to)
    if (build.job !== 'bundle') {
      // Its own builder, so the job's other docker builds keep the default driver and its images.
      const setup = steps.find((step) => step.uses?.startsWith('docker/setup-buildx-action@'))
      expect(String(setup?.with?.use)).toBe('false')
      expect(config.builder).toBe(`\${{ steps.${setup?.id}.outputs.name }}`)
      // The image as plain docker build made it, with no attestation manifests beside it.
      expect(String(config.provenance)).toBe('false')
      expect(String(config.sbom)).toBe('false')
    }
  })
}

test('every scope a build reads is one a build saves', () => {
  const saved = new Set<string>()
  for (const file of ['ci-acceptance.yml', 'any-host.yml', 'release.yml', 'ci.yml', 'measure.yml']) {
    for (const job of Object.values(workflow(file))) {
      for (const step of job.steps ?? []) {
        const to = String(step.with?.['cache-to'] ?? '')
        for (const scope of to.matchAll(/type=gha,scope=([a-z0-9-]+)/g)) saved.add(scope[1])
      }
    }
  }
  for (const build of builds) for (const scope of build.from) expect(saved.has(scope), scope).toBe(true)
})

test('no workflow builds the Dockerfile with plain docker build', () => {
  for (const file of ['ci-acceptance.yml', 'any-host.yml', 'release.yml', 'ci.yml', 'measure.yml']) {
    const plain = read(`.github/workflows/${file}`)
      .split('\n')
      .filter((line) => /\bdocker build\b/.test(line) && !/ -f /.test(line) && /\s\.$/.test(line.trim()))
    expect(plain, file).toEqual([])
  }
})

test('the dependencies compile from the manifests before the sources arrive', () => {
  const dockerfile = read('Dockerfile')
  const build = dockerfile.split(/^FROM /m).find((stage) => stage.split('\n', 1)[0].endsWith(' AS build')) ?? ''
  const lines = build.split('\n')
  const cargo = lines.findIndex((line) => line.includes('cargo build --locked --release'))
  const compile = lines.findLastIndex((line, index) => index <= cargo && line.startsWith('RUN '))
  const dependencies = lines.slice(compile).join('\n').split(/^COPY /m)[0]
  expect(dependencies).toContain('cargo build --locked --release')
  // Nothing of the stand-ins survives for the real build to take as already compiled.
  expect(dependencies).toContain('cargo clean --locked --release --package hermitboxd --package hermitbox-agent')
  const copied = lines.slice(0, compile).filter((line) => line.startsWith('COPY '))
  const manifest = Bun.TOML.parse(read('Cargo.toml')) as { workspace: { members: string[] } }
  expect(copied).toEqual([
    'COPY Cargo.toml Cargo.lock ./',
    ...manifest.workspace.members.map((member) => `COPY ${member}/Cargo.toml ${member}/Cargo.toml`),
  ])
  // The real build, the one the image ships, after the sources.
  const sources = lines.indexOf('COPY src src')
  expect(sources).toBeGreaterThan(cargo)
  expect(lines.slice(sources).join('\n')).toContain('RUN cargo build --locked --release')
})
