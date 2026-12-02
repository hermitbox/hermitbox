// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The release's own crates in every committed Cargo.lock, against Cargo.toml's version, for
 * `release.ts check`: a lockfile that still pins the previous release names itself. It reads only
 * the workspace's crates, never what a lockfile resolved for anything else.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type Manifest = {
  package?: { name?: string }
  workspace?: { members?: string[]; package?: { version?: string } }
}
type Lockfile = { package?: { name: string; version: string }[] }

const manifest = (path: string) =>
  Bun.TOML.parse(readFileSync(path, 'utf8')) as Manifest

/** Cargo.toml's release version and the crates that take it: the root package, workspace members and the Rust SDK. */
export function releaseCrates(root: string): {
  version: string
  crates: string[]
} {
  const workspace = manifest(join(root, 'Cargo.toml'))
  const version = workspace.workspace?.package?.version
  if (!version) throw new Error('Cargo.toml has no workspace.package version')
  const members = (workspace.workspace?.members ?? []).map(
    (member) => manifest(join(root, member, 'Cargo.toml')).package?.name,
  )
  const rustSdkManifest = join(root, 'sdk/rust/Cargo.toml')
  const rustSdk = existsSync(rustSdkManifest)
    ? manifest(rustSdkManifest).package?.name
    : undefined
  const crates = [workspace.package?.name, ...members, rustSdk].filter(
    (name): name is string => !!name,
  )
  return { version, crates }
}

/** Every Cargo.lock git tracks under `root`, relative to it. */
export function committedLockfiles(root: string): string[] {
  const listed = Bun.spawnSync(
    ['git', 'ls-files', '-z', '--', ':(glob)**/Cargo.lock'],
    { cwd: root },
  )
  if (listed.exitCode !== 0)
    throw new Error(`git ls-files failed: ${listed.stderr.toString().trim()}`)
  return listed.stdout.toString().split('\0').filter(Boolean).sort()
}

/** One line per committed lockfile that lists a release crate at another version; none when all agree. */
export function lockfileDrift(root: string): string[] {
  const { version, crates } = releaseCrates(root)
  const drift: string[] = []
  for (const file of committedLockfiles(root)) {
    const lock = Bun.TOML.parse(
      readFileSync(join(root, file), 'utf8'),
    ) as Lockfile
    const stale = (lock.package ?? []).filter(
      (entry) => crates.includes(entry.name) && entry.version !== version,
    )
    if (stale.length === 0) continue
    const listed = stale
      .map((entry) => `${entry.name} ${entry.version}`)
      .join(', ')
    const manifestPath = join(file, '..', 'Cargo.toml')
    const update = stale.map((entry) => ` -p ${entry.name}`).join('')
    drift.push(
      `${file} lists ${listed}, not Cargo.toml's ${version}; run cargo update --manifest-path ${manifestPath}${update}`,
    )
  }
  return drift
}
