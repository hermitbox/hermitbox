// SPDX-License-Identifier: AGPL-3.0-only
/** doctor --fix makes what this account may make, names the sudo command for the rest, and has
 * nothing to offer where the host itself lacks the thing. */
import { expect, test } from 'bun:test'
import { applyFixes, fixesFor } from '../src/doctor-fix.ts'
import { plainEvidence } from '../src/doctor-view.ts'
import { quietProgress } from '../src/progress.ts'

const off = { state: 'off' as const, evidence: '', action: '' }
const on = { state: 'on' as const, evidence: '', action: '' }
const style = { live: false, color: 'none' as const, width: 80 }

test('fixes come only from what is off, and kvm only where the host has the device', () => {
  expect(
    fixesFor({ capabilities: { linger: off, systemd: off } }, 'someone'),
  ).toEqual([])
  const probe = { capabilities: { linger: off, kvm: off, 'kvm-device': off } }
  const without = fixesFor(probe, 'someone', () => false)
  expect(without.map((fix) => fix.command)).toEqual([
    ['loginctl', 'enable-linger', 'someone'],
  ])
  const withDevice = fixesFor(probe, 'someone', () => true)
  expect(withDevice[1]).toMatchObject({
    names: ['kvm', 'kvm-device'],
    command: ['usermod', '--append', '--groups', 'kvm', 'someone'],
    root: true,
  })
  expect(
    fixesFor({ capabilities: { linger: on, kvm: on } }, 'someone', () => true),
  ).toEqual([])
})

test('no group change where the account opens /dev/kvm and kvm is off for another reason', () => {
  // An aarch64 host, or a guest that didn't run: the device is this account's already.
  expect(
    fixesFor(
      { capabilities: { kvm: off, 'kvm-device': on } },
      'someone',
      () => true,
    ),
  ).toEqual([])
})

test('an ordinary account makes its own fixes and gets the sudo command for the rest', async () => {
  const ran: string[][] = []
  const fixes = fixesFor(
    { capabilities: { linger: off, kvm: off, 'kvm-device': off } },
    'someone',
    () => true,
  )
  const lines = await applyFixes(
    fixes,
    style,
    false,
    quietProgress,
    async (command) => {
      ran.push(command)
      return { ok: true, detail: '' }
    },
  )
  expect(ran).toEqual([['loginctl', 'enable-linger', 'someone']])
  const text = lines.join('\n')
  expect(text).toContain('$ sudo usermod --append --groups kvm someone')
  expect(text).toContain('Log out and back in, then run hermitbox up')
})

test('a refused fix is offered with sudo; root runs everything', async () => {
  const fixes = fixesFor(
    { capabilities: { linger: off, kvm: off, 'kvm-device': off } },
    'someone',
    () => true,
  )
  const refused = await applyFixes(
    fixes,
    style,
    false,
    quietProgress,
    async () => ({
      ok: false,
      detail: 'Access denied',
    }),
  )
  expect(refused.join('\n')).toContain('$ sudo loginctl enable-linger someone')
  const ran: string[][] = []
  const asRoot = await applyFixes(
    fixes,
    style,
    true,
    quietProgress,
    async (command) => {
      ran.push(command)
      return { ok: true, detail: '' }
    },
  )
  expect(ran).toHaveLength(2)
  expect(asRoot.join('\n')).not.toContain('sudo')
  expect(
    (await applyFixes([], style, false, quietProgress)).join('\n'),
  ).toContain("Nothing that is off here is this account's to change")
})

test('operating system errors read as plain words', () => {
  expect(
    plainEvidence(
      'VM requires working /dev/kvm: No such file or directory (os error 2)',
    ),
  ).toBe('VM requires working /dev/kvm: not on this host')
  expect(plainEvidence('/dev/fuse: Permission denied (os error 13)')).toBe(
    '/dev/fuse: this account may not use it',
  )
})
