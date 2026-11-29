// SPDX-License-Identifier: AGPL-3.0-only
/** The server preset's namespace helper and AppArmor profile (cli/src/up-namespaces.ts): the
 * release archive unpacked and replaced whole, unsafe archives refused, and the profile loaded,
 * unloaded and removed as the installed hermitboxd names it. */
import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import {
  installNamespaceHelper,
  NAMESPACE_PROFILE,
  namespaceProfileUndo,
  reconcileNamespaceProfile,
} from '../src/up-namespaces.ts'

const helper = nodeSchema['x-hermitbox-process'].namespaceHelper
const run = async (args: string[]) => {
  const child = Bun.spawnSync(args, { stderr: 'pipe' })
  if (child.exitCode !== 0)
    throw new Error(`${args[0]} failed: ${child.stderr}`)
}
const temporary = (work: (dir: string) => Promise<void>) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-namespaces-test-'))
  try {
    await work(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
// The release's archive, as deploy/namespace-archive.sh packs a staged helper directory.
async function archive(
  dir: string,
  name: string,
  bwrap: string,
  extra?: (top: string) => void,
) {
  const from = join(dir, `${name}-staged`)
  mkdirSync(join(from, 'namespaces/bin'), { recursive: true })
  mkdirSync(join(from, 'namespaces/lib'))
  writeFileSync(join(from, helper), bwrap, { mode: 0o755 })
  writeFileSync(join(from, 'namespaces/lib/libcap.so.2'), 'library', {
    mode: 0o644,
  })
  extra?.(join(from, 'namespaces'))
  const path = join(dir, `${name}.tar.gz`)
  await run(['sh', 'deploy/namespace-archive.sh', from, path])
  return path
}

test(
  'the server preset unpacks the release helper beside the agent and replaces it whole',
  temporary(async (dir) => {
    const agent = join(dir, 'lib')
    mkdirSync(agent)
    const first = await archive(dir, 'first', 'first helper')
    expect(await installNamespaceHelper(first, agent, run)).toBe(true)
    expect(readFileSync(join(agent, helper), 'utf8')).toBe('first helper')
    expect(await installNamespaceHelper(first, agent, run)).toBe(false)

    writeFileSync(
      join(agent, 'namespaces/lib/stale'),
      'left by an older release',
    )
    const second = await archive(dir, 'second', 'second helper')
    expect(await installNamespaceHelper(second, agent, run)).toBe(true)
    expect(readFileSync(join(agent, helper), 'utf8')).toBe('second helper')
    expect(existsSync(join(agent, 'namespaces/lib/stale'))).toBe(false)

    const linked = await archive(dir, 'linked', 'linked helper', (top) =>
      symlinkSync('/bin/sh', join(top, 'lib/sh')),
    )
    await expect(installNamespaceHelper(linked, agent, run)).rejects.toThrow(
      'protected files',
    )
    const writable = await archive(dir, 'writable', 'writable helper', (top) =>
      chmodSync(join(top, 'lib'), 0o777),
    )
    await expect(installNamespaceHelper(writable, agent, run)).rejects.toThrow(
      'protected files',
    )
    expect(readFileSync(join(agent, helper), 'utf8')).toBe('second helper')
  }),
)

test(
  'the profile is installed and loaded where hermitboxd names one, and unloaded and removed where it names none',
  temporary(async (dir) => {
    const profile = join(dir, 'hermitbox-namespaces')
    const named = join(dir, 'named')
    writeFileSync(
      named,
      'profile hermitbox-namespaces "/usr/local/lib/hermitbox/namespaces/bin/bwrap" flags=(unconfined) {\n  userns,\n}\n',
    )
    const hermitboxd = join(dir, 'hermitboxd')
    // A stand-in for the installed hermitboxd: what `namespace-profile` prints, from a file a test sets.
    writeFileSync(
      hermitboxd,
      `#!/bin/sh\n[ "$1 $2 $3" = "namespace-profile --agent /agent" ] || exit 2\ncat "${named}"\n`,
      {
        mode: 0o755,
      },
    )
    const ran: string[][] = []
    const parser = join(dir, 'bin')
    mkdirSync(parser)
    writeFileSync(join(parser, 'apparmor_parser'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    })
    const path = process.env.PATH
    process.env.PATH = `${parser}:${path}`
    try {
      const record = async (args: string[]) => void ran.push(args)
      expect(
        await reconcileNamespaceProfile(hermitboxd, '/agent', record, profile),
      ).toBe(true)
      expect(readFileSync(profile, 'utf8')).toBe(readFileSync(named, 'utf8'))
      expect(ran).toEqual([['apparmor_parser', '-r', profile]])
      expect(
        await reconcileNamespaceProfile(hermitboxd, '/agent', record, profile),
      ).toBe(false)
      expect(ran.length).toBe(2)

      writeFileSync(named, '')
      expect(
        await reconcileNamespaceProfile(hermitboxd, '/agent', record, profile),
      ).toBe(true)
      expect(ran.at(-1)).toEqual(['apparmor_parser', '-R', profile])
      expect(existsSync(profile)).toBe(false)
      expect(
        await reconcileNamespaceProfile(hermitboxd, '/agent', record, profile),
      ).toBe(false)
      expect(ran.length).toBe(3)

      await expect(
        reconcileNamespaceProfile(hermitboxd, '/elsewhere', record, profile),
      ).rejects.toThrow('could not name')
    } finally {
      process.env.PATH = path
    }
  }),
)

test('the undo step unloads the profile the installer loads', () => {
  expect(namespaceProfileUndo()).toBe(
    `Where ${NAMESPACE_PROFILE} exists: apparmor_parser -R ${NAMESPACE_PROFILE}, then remove it`,
  )
})
