// SPDX-License-Identifier: AGPL-3.0-only
/** `hermitbox doctor --fix`: the changes doctor's measurements name that this account may make,
 * made one by one as steps, and for each that needs root on an account without it, the one sudo
 * command that would make it. A fix only adds what a capability is missing: it never removes data
 * and never turns a guarantee off. Not for deciding what is off, which the daemon's probe
 * measures, and not for installing Hermitbox, which `hermitbox up` does. */
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import type { HostProbe } from '../../deploy/host-probe.ts'
import { paint, type Style } from './brand.ts'
import { type Progress, streamProgress } from './progress.ts'

/** One change: what it does, the command, and whether it needs root. */
export type Fix = {
  /** The capabilities it turns on. */
  names: string[]
  title: string
  done: string
  command: string[]
  root: boolean
  /** What else it takes before the change counts, said once it is made. */
  after?: string
}

/** The fixes for what `probe` measured off, one per change however many capabilities it serves.
 * A capability without an entry here has nothing this command can change. */
export function fixesFor(
  probe: Pick<HostProbe, 'capabilities'>,
  user = userInfo().username,
  exists: (path: string) => boolean = existsSync,
) {
  const off = (name: string) => {
    const state = probe.capabilities[name]?.state
    return state !== undefined && state !== 'on'
  }
  const fixes: Fix[] = []
  // Linger is logind's: a host without systemd has nothing to keep running.
  if (off('linger') && !off('systemd'))
    fixes.push({
      names: ['linger'],
      title: 'Keeping your services running after you log out',
      done: 'Kept your services running after you log out',
      command: ['loginctl', 'enable-linger', user],
      root: false,
    })
  // Only an account that can't open the device gains anything from the group: with the device
  // open to it, kvm is off for another reason (an architecture, a guest that didn't run), which
  // no group changes. Without the device, the host has no virtualisation to share.
  if (off('kvm-device') && exists('/dev/kvm'))
    fixes.push({
      names: ['kvm', 'kvm-device'].filter(off),
      title: 'Giving you access to /dev/kvm',
      done: 'Gave you access to /dev/kvm',
      command: ['usermod', '--append', '--groups', 'kvm', user],
      root: true,
      after: 'Log out and back in, then run hermitbox up',
    })
  return fixes
}

/** A command as a person types it. */
const typed = (command: string[]) =>
  command.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word}'`))

/** Run `command`; its output goes to a log a person reads only when it fails. */
async function attempt(command: string[]) {
  try {
    const child = Bun.spawn(command, {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { ok: code === 0, detail: stderr.trim() }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}

/** Make every fix this account may make; for the rest, the sudo commands. Returns the lines to
 * print after the steps. */
export async function applyFixes(
  fixes: Fix[],
  style: Style,
  root = process.getuid?.() === 0,
  progress: Progress = streamProgress(),
  run: typeof attempt = attempt,
) {
  const lines: string[] = []
  const sudo: string[][] = []
  const afterwards = new Set<string>()
  for (const fix of fixes) {
    if (fix.root && !root) {
      sudo.push(fix.command)
      if (fix.after) afterwards.add(fix.after)
      continue
    }
    const step = progress.step(fix.title, fix.done)
    const result = await run(fix.command)
    if (result.ok) {
      step.done(fix.names.join(', '))
      if (fix.after) afterwards.add(fix.after)
      continue
    }
    step.fail()
    // The change needs rights this account lacks after all: root can make it.
    if (!root) sudo.push(fix.command)
    else lines.push(`  ${paint(style, 'muted', result.detail)}`)
  }
  if (!fixes.length)
    lines.push(
      `  ${paint(style, 'ok', '✓')} Nothing that is off here is this account's to change; hermitbox doctor says why`,
    )
  if (sudo.length)
    lines.push(
      '',
      `  ${paint(style, undefined, 'Needs root', true)}${paint(style, 'muted', '  run this, then hermitbox doctor again')}`,
      ...sudo.map(
        (command) =>
          `    ${paint(style, 'prompt', '$', true)} sudo ${typed(command).join(' ')}`,
      ),
    )
  for (const text of afterwards) lines.push('', `  ${text}`)
  return lines
}
