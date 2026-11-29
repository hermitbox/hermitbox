// SPDX-License-Identifier: AGPL-3.0-only
/** Builds the documentation of every earlier release into `dist/` beside the current version's,
 * so one deploy of `infra/docs` serves them all: a deploy uploads only what `dist/` holds, and an
 * older version left out answers 404. Each release's pages come from the last commit of main's
 * history that still carried its version (the parent of the commit that raised it), which is the
 * documentation as it stood when the next release replaced it. Run after build.ts, with the same
 * HERMITBOX_SITE_URL, in a full clone with its tags.
 *
 * Not for the current version's pages (build.ts) or for publishing (`wrangler deploy`). */
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sourceGit } from './artifact.ts'
import { version as current } from './settings.ts'
import { root, site } from './sources.ts'

/** A commit of main's first-parent history that changed `Cargo.toml`, with the version on each side. */
export type VersionChange = { commit: string; before: string; after: string }

/** The commit to build each earlier released version from, newest version first. */
export function earlierReleases(
  changes: VersionChange[],
  released: Set<string>,
  now: string,
) {
  const builds = new Map<string, string>()
  for (const { commit, before, after } of changes) {
    if (
      before === after ||
      before === now ||
      builds.has(before) ||
      !released.has(before)
    )
      continue
    builds.set(before, `${commit}^`)
  }
  return builds
}

const cargoVersion = (commit: string) => {
  const found = /^version = "([^"]+)"$/m.exec(
    sourceGit(root, 'show', `${commit}:Cargo.toml`),
  )
  if (!found?.[1]) throw new Error(`Cargo.toml at ${commit} has no version`)
  return found[1]
}

function versionChanges(): VersionChange[] {
  return sourceGit(
    root,
    'rev-list',
    '--first-parent',
    'HEAD',
    '--',
    'Cargo.toml',
  )
    .split('\n')
    .filter(Boolean)
    .filter((commit) =>
      sourceGit(root, 'rev-list', '--parents', '-n', '1', commit)
        .trim()
        .includes(' '),
    )
    .map((commit) => ({
      commit,
      before: cargoVersion(`${commit}^`),
      after: cargoVersion(commit),
    }))
}

function build(release: string, commit: string) {
  const checkout = mkdtempSync(join(tmpdir(), `hermitbox-docs-v${release}-`))
  sourceGit(root, 'worktree', 'add', '--detach', checkout, commit)
  try {
    if (!existsSync(join(checkout, 'site/tools/build.ts'))) {
      console.log(
        `Releases: v${release} predates the documentation site; skipped`,
      )
      return
    }
    for (const [cwd, args] of [
      [checkout, ['install', '--frozen-lockfile']],
      [join(checkout, 'site'), ['install', '--frozen-lockfile']],
      [join(checkout, 'site'), ['tools/build.ts']],
    ] as const) {
      const run = Bun.spawnSync(['bun', ...args], {
        cwd,
        stdout: 'inherit',
        stderr: 'inherit',
      })
      if (run.exitCode !== 0)
        throw new Error(`v${release}: bun ${args.join(' ')} failed in ${cwd}`)
    }
    cpSync(
      join(checkout, 'site/dist', `v${release}`),
      join(site, 'dist', `v${release}`),
      { recursive: true },
    )
    console.log(`Releases: v${release} built from ${commit}`)
  } finally {
    sourceGit(root, 'worktree', 'remove', '--force', checkout)
    rmSync(checkout, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  if (
    sourceGit(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false'
  )
    throw new Error(
      'Releases need the full history: fetch with --unshallow and --tags',
    )
  if (!existsSync(join(site, 'dist', `v${current}`)))
    throw new Error('Run tools/build.ts first')
  const tags = sourceGit(root, 'tag', '--list', 'v*')
    .split('\n')
    .filter(Boolean)
  const released = new Set(tags.map((tag) => tag.slice(1)))
  const builds = earlierReleases(versionChanges(), released, current)
  for (const [release, commit] of builds) build(release, commit)
  console.log(
    `Releases: dist/ holds v${current} and ${builds.size} earlier release(s)`,
  )
}
