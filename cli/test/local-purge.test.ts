// SPDX-License-Identifier: AGPL-3.0-only
/** The user preset's files stay in its XDG directories, the lifecycle lock among them, and a
 * purge removes every one of them, and reports a shell profile it only took its PATH block out of
 * as edited, not removed. */
import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { down } from '../src/down.ts'
import { acquireLifecycle } from '../src/up-local-lock.ts'
import { installProfiles } from '../src/up-local-profile.ts'
import { writeInstallation } from '../src/up-local-record.ts'
import * as locations from '../src/up-paths.ts'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true })
})

test('the lifecycle lock is in the runtime directory, not the home directory', () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-paths-'))
  homes.push(home)
  for (const env of [{}, { XDG_RUNTIME_DIR: join(home, 'run') }]) {
    const paths = locations.userPaths(env, home)
    expect(paths.operation).toBe(join(paths.runtime, 'operation.sqlite'))
    expect(relative(home, paths.operation).split('/').length).toBeGreaterThan(1)
  }
})

for (const runtime of [undefined, '.cache'])
  test(`a purge removes the lifecycle lock and its runtime directory, runtime ${runtime ?? 'default'}`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'hermitbox-purge-'))
    homes.push(home)
    // XDG_RUNTIME_DIR=$HOME/.cache makes the runtime directory the cache directory too.
    const paths = locations.userPaths(
      runtime ? { XDG_RUNTIME_DIR: join(home, runtime) } : {},
      home,
    )
    const spy = spyOn(locations, 'userPaths').mockReturnValue(paths)
    try {
      for (const path of [paths.config, paths.data, paths.state, paths.runtime])
        mkdirSync(path, { recursive: true, mode: 0o700 })
      const profile = join(home, '.profile')
      writeFileSync(profile, 'export EDITOR=vi\n')
      writeInstallation({
        profiles: installProfiles(paths, [], '/bin/sh'),
        version: HERMITBOX_VERSION,
        digest: 'a'.repeat(64),
        bundle: join(paths.data, 'releases/fixture'),
        preset: 'user',
        tier: 'process',
        runtime: 'process',
        apiUrl: 'http://127.0.0.1:7331',
        clientConfig: paths.client,
        paths,
        userUnit: false,
        enabledLinger: false,
      })
      acquireLifecycle(paths.operation)()
      expect(existsSync(paths.operation)).toBe(true)
      const result = (await down(['--preset', 'user', '--purge'])) as {
        removed: string[]
        edited?: string[]
      }
      expect(result.removed).not.toContain(profile)
      expect(result.edited).toEqual([profile])
      expect(readFileSync(profile, 'utf8')).toBe('export EDITOR=vi\n')
      expect(result.removed).toContain(paths.operation)
      expect(result.removed).toContain(paths.runtime)
      for (const path of [paths.operation, paths.runtime, paths.config])
        expect(existsSync(path)).toBe(false)
      expect(
        readdirSync(home).filter((name) => name.includes('hermitbox')),
      ).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
