// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `release.ts check`'s lockfile guard (control/tools/release-lockfiles.ts): every committed
 * Cargo.lock lists the workspace's crates at Cargo.toml's version, and one that doesn't is named.
 */

import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  committedLockfiles,
  lockfileDrift,
  releaseCrates,
} from '../tools/release-lockfiles.ts'

const repository = new URL('../../', import.meta.url).pathname

const lock = (entries: [string, string][]) =>
  `version = 4\n\n${entries.map(([name, version]) => `[[package]]\nname = "${name}"\nversion = "${version}"\n`).join('\n')}`

/** A git repository shaped like ours at `version`, with the given lockfiles added to its index. */
function workspace(
  version: string,
  tracked: Record<string, string>,
  untracked: Record<string, string> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'hermitbox-release-lockfiles-'))
  const files: Record<string, string> = {
    'Cargo.toml': `[package]\nname = "hermitboxd"\nversion.workspace = true\n\n[workspace]\nmembers = ["agent"]\nexclude = ["vm-image", "sdk/rust"]\n\n[workspace.package]\nversion = "${version}"\n`,
    'agent/Cargo.toml':
      '[package]\nname = "hermitbox-agent"\nversion.workspace = true\n',
    'vm-image/Cargo.toml':
      '[package]\nname = "hermitbox-vm-image"\nversion = "0.0.0"\n',
    'sdk/rust/Cargo.toml': `[package]\nname = "hermitbox"\nversion = "${version}"\n`,
    ...tracked,
  }
  for (const [path, contents] of Object.entries({ ...files, ...untracked })) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), contents)
  }
  for (const command of [
    ['git', 'init', '-q'],
    ['git', 'add', '--', ...Object.keys(files)],
  ]) {
    expect(Bun.spawnSync(command, { cwd: root }).exitCode).toBe(0)
  }
  return root
}

test('the release crates are the root package, workspace members and Rust SDK, at the workspace version', () => {
  const root = workspace('0.2.0', {})
  expect(releaseCrates(root)).toEqual({
    version: '0.2.0',
    crates: ['hermitboxd', 'hermitbox-agent', 'hermitbox'],
  })
})

test('a committed lockfile behind Cargo.toml is named with the crates it lists and the command that fixes it', () => {
  const current = lock([
    ['hermitbox-agent', '0.2.0'],
    ['hermitboxd', '0.2.0'],
    ['serde', '1.0.0'],
  ])
  const root = workspace(
    '0.2.0',
    {
      'Cargo.lock': current,
      'sdk/rust/Cargo.lock': lock([
        ['hermitbox', '0.1.0'],
        ['serde', '1.0.0'],
      ]),
      'vm-image/Cargo.lock': lock([
        ['hermitbox-agent', '0.1.0'],
        ['hermitbox-vm-image', '0.0.0'],
        ['hermitboxd', '0.1.0'],
      ]),
      'templates/stacks/rust/standalone/Cargo.lock': lock([
        ['hermitbox-rust-starter', '0.1.0'],
      ]),
    },
    // Not committed, so not the release's: a build's own lockfile is no drift.
    { 'scratch/Cargo.lock': lock([['hermitboxd', '0.0.1']]) },
  )
  expect(committedLockfiles(root)).toEqual([
    'Cargo.lock',
    'sdk/rust/Cargo.lock',
    'templates/stacks/rust/standalone/Cargo.lock',
    'vm-image/Cargo.lock',
  ])
  expect(lockfileDrift(root)).toEqual([
    "sdk/rust/Cargo.lock lists hermitbox 0.1.0, not Cargo.toml's 0.2.0; run cargo update --manifest-path sdk/rust/Cargo.toml -p hermitbox",
    "vm-image/Cargo.lock lists hermitbox-agent 0.1.0, hermitboxd 0.1.0, not Cargo.toml's 0.2.0; run cargo update --manifest-path vm-image/Cargo.toml -p hermitbox-agent -p hermitboxd",
  ])
})

test('the root lockfile is checked too', () => {
  const root = workspace('0.2.0', {
    'Cargo.lock': lock([['hermitboxd', '0.1.0']]),
  })
  expect(lockfileDrift(root)).toEqual([
    "Cargo.lock lists hermitboxd 0.1.0, not Cargo.toml's 0.2.0; run cargo update --manifest-path Cargo.toml -p hermitboxd",
  ])
})

test("this repository's committed lockfiles, the root's, the Rust SDK's and the VM image's among them, agree with Cargo.toml", () => {
  expect(committedLockfiles(repository)).toEqual(
    expect.arrayContaining([
      'Cargo.lock',
      'sdk/rust/Cargo.lock',
      'vm-image/Cargo.lock',
    ]),
  )
  expect(lockfileDrift(repository)).toEqual([])
})
