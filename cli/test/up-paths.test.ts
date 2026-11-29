// SPDX-License-Identifier: AGPL-3.0-only
/** The user preset's owned-path check, with a user-private group (umask 002). */
import { expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extendedAcl, ownedPath, privateGroup } from '../src/up-paths.ts'

const passwd =
  'root:x:0:0::/root:/bin/sh\nada:x:1000:1000::/home/ada:/bin/sh\nbob:x:1001:1001::/home/bob:/bin/sh\n'

test('a group is private when only its owner is in it', () => {
  expect(privateGroup(1000, 1000, { passwd, group: 'ada:x:1000:\n' })).toBe(
    true,
  )
  expect(privateGroup(1000, 1000, { passwd, group: 'ada:x:1000:ada\n' })).toBe(
    true,
  )
})

test('a group with another member, another account or no entry is not private', () => {
  expect(privateGroup(1000, 1000, { passwd, group: 'ada:x:1000:bob\n' })).toBe(
    false,
  )
  expect(
    privateGroup(1000, 1000, {
      passwd: `${passwd}eve:x:1002:1000::/:/bin/sh\n`,
      group: 'ada:x:1000:\n',
    }),
  ).toBe(false)
  expect(privateGroup(1000, 1000, { passwd, group: '' })).toBe(false)
  expect(
    privateGroup(1000, 1000, {
      passwd,
      group: 'ada:x:1000:\nada-extra:x:1000:bob\n',
    }),
  ).toBe(false)
  expect(privateGroup(1001, 1000, { passwd, group: 'bob:x:1001:\n' })).toBe(
    false,
  )
  expect(
    privateGroup(1000, undefined, { passwd, group: 'ada:x:1000:\n' }),
  ).toBe(false)
})

test('a world-writable directory is refused, a group-writable one only outside a private group', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hermitbox-paths-')))
  const local = join(home, '.local')
  mkdirSync(local)
  chmodSync(home, 0o755)
  chmodSync(local, 0o777)
  expect(() => ownedPath(join(local, 'bin/hermitbox'), home)).toThrow(
    'not writable by others',
  )
  chmodSync(local, 0o775)
  const gid = statSync(local).gid
  const shouldPass = privateGroup(gid, process.getuid?.())
  if (shouldPass)
    expect(ownedPath(join(local, 'bin/hermitbox'), home)).toBe(
      join(local, 'bin/hermitbox'),
    )
  else
    expect(() => ownedPath(join(local, 'bin/hermitbox'), home)).toThrow(
      'not writable by others',
    )
  chmodSync(local, 0o755)
  expect(ownedPath(join(local, 'bin/hermitbox'), home)).toBe(
    join(local, 'bin/hermitbox'),
  )
})

test('a path without an extended ACL reads as none, and a missing one as unknown', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hermitbox-acl-')))
  const gnu = Bun.spawnSync(['ls', '--version'])
    .stdout.toString()
    .includes('GNU coreutils')
  expect(extendedAcl(dir)).toBe(!gnu)
  expect(extendedAcl(join(dir, 'absent'))).toBe(true)
})
