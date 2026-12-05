// SPDX-License-Identifier: AGPL-3.0-only
/** `hermitbox doctor` for a person at a terminal: the probe's own measurements, grouped. The tiers
 * come first as badges; then each tier or capability that is off, named together with the others
 * one action turns on, with why in one line and that action; what is on gets a tick and nothing
 * more. Not for measuring, which the daemon's probe does, and not for scripts, which read
 * `--json` or the probe's plain text. */
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import type { HostProbe } from '../../deploy/host-probe.ts'
import { logo, paint, type Style, type Tone } from './brand.ts'

type Measured = HostProbe['tiers'][string]
const indent = '  '
/** The columns the mark and its gap take before the words beside it. */
const MARK_WIDTH = 22

/** What a state looks like: its mark and tone. */
const LOOK: Record<string, [string, Tone]> = {
  on: ['✓', 'ok'],
  off: ['✗', 'error'],
  unknown: ['?', 'box'],
}
const look = (state: string): [string, Tone] => LOOK[state] ?? ['?', 'muted']

/** A probe's evidence in plain words: an operating system's error for a path that is not there
 * says the host has no such path. */
export function plainEvidence(text: string) {
  return text
    .replaceAll(
      ': No such file or directory (os error 2)',
      ': not on this host',
    )
    .replaceAll(
      ': Permission denied (os error 13)',
      ': this account may not use it',
    )
}
/** The first line of `text`, cut to `width` columns. */
function oneLine(text: string, width: number) {
  const first = [...(text.split('\n')[0] ?? '')]
  return first.length > width
    ? `${first.slice(0, Math.max(1, width - 1)).join('')}…`
    : first.join('')
}
/** `text` broken at spaces into lines no wider than `width`. */
function wrap(text: string, width: number) {
  const lines: string[] = []
  let current = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (current && current.length + 1 + word.length > width) {
      lines.push(current)
      current = word
    } else current = current ? `${current} ${word}` : word
  }
  if (current) lines.push(current)
  return lines
}

/** Entries that are not on, grouped by the one action that turns them on. */
function groups(entries: [string, Measured][]) {
  const byAction = new Map<string, [string, Measured][]>()
  for (const entry of entries) {
    if (entry[1].state === 'on') continue
    const key = `${entry[1].state}\n${entry[1].action}`
    byAction.set(key, [...(byAction.get(key) ?? []), entry])
  }
  return [...byAction.values()]
}

/** The header: the mark with the command, release and host beside it. */
function header(style: Style, probe: HostProbe) {
  const facts = [
    HERMITBOX_VERSION,
    probe.architecture,
    probe.cLibrary,
    probe.landlockAbi ? `Landlock ABI ${probe.landlockAbi}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const mark = logo(style, 2, true)
  const words = [
    '',
    '',
    `${paint(style, undefined, 'hermitbox doctor', true)}`,
    paint(style, 'muted', facts),
  ]
  const widest = Math.max(0, ...mark.map((line) => Bun.stripANSI(line).length))
  if (!mark.length) return ['', `${indent}${words[2]}  ${words[3]}`, '']
  return [
    '',
    ...mark.map(
      (line, row) =>
        `${line}${words[row] ? `${' '.repeat(Math.max(MARK_WIDTH, widest + 3) - Bun.stripANSI(line).length)}${words[row]}` : ''}`,
    ),
    '',
  ]
}

/** One group of things that are off: their names, why, and what turns them on. */
function offGroup(style: Style, members: [string, Measured][]) {
  const [first] = members as [[string, Measured]]
  const [mark, tone] = look(first[1].state)
  const room = Math.max(30, Math.min(style.width, 100) - 8)
  const names = members.map(([name]) => name).join(', ')
  const lines = [
    `${indent}${paint(style, tone, mark)} ${paint(style, undefined, names, true)}${first[1].state === 'off' ? '' : paint(style, 'muted', `  ${first[1].state}`)}`,
  ]
  if (first[1].evidence)
    lines.push(
      `${indent}    ${paint(style, 'muted', oneLine(plainEvidence(first[1].evidence), room))}`,
    )
  for (const [index, text] of wrap(first[1].action, room - 2).entries())
    lines.push(
      `${indent}    ${paint(style, 'claw', index ? ' ' : '→')} ${text}`,
    )
  return lines
}

/** Ticks for everything on, as many to a line as fit. */
function onList(style: Style, names: string[]) {
  const room = Math.max(30, Math.min(style.width, 100) - 4)
  const lines: string[] = []
  let line = ''
  let length = 0
  for (const name of names) {
    const width = name.length + 4
    if (length && length + width > room) {
      lines.push(`${indent}${line.trimEnd()}`)
      line = ''
      length = 0
    }
    line += `${paint(style, 'ok', '✓')} ${name}  `
    length += width
  }
  if (line) lines.push(`${indent}${line.trimEnd()}`)
  return lines
}

/** What a root server install has no use for: its services are the system's, so a user
 * session and its linger never keep them running. */
const USER_SESSION = ['linger', 'user-session']

/** The measurements that apply to this installation: a server install leaves out a user
 * session's. */
export function applicable(probe: HostProbe, server: boolean): HostProbe {
  if (!server) return probe
  return {
    ...probe,
    capabilities: Object.fromEntries(
      Object.entries(probe.capabilities).filter(
        ([name]) => !USER_SESSION.includes(name),
      ),
    ),
  }
}

/** The whole report as terminal lines. */
export function doctorLines(probe: HostProbe, style: Style) {
  const lines = header(style, probe)
  const heading = (text: string) =>
    lines.push(`${indent}${paint(style, undefined, text, true)}`)
  const tiers = Object.entries(probe.tiers)
  heading('Sandbox tiers')
  lines.push(
    `${indent}${tiers
      .map(([name, measured]) => {
        const [mark, tone] = look(measured.state)
        return `${paint(style, tone, mark)} ${paint(style, measured.state === 'on' ? undefined : 'muted', name)}`
      })
      .join('   ')}`,
  )
  for (const members of groups(tiers)) {
    lines.push('')
    lines.push(...offGroup(style, members))
  }
  const capabilities = Object.entries(probe.capabilities)
  const on = capabilities.filter(([, measured]) => measured.state === 'on')
  lines.push('')
  heading(
    `Capabilities  ${paint(style, 'muted', `${on.length} of ${capabilities.length} on`)}`,
  )
  lines.push(
    ...onList(
      style,
      on.map(([name]) => name),
    ),
  )
  for (const members of groups(capabilities)) {
    lines.push('')
    lines.push(...offGroup(style, members))
  }
  lines.push(
    '',
    `${indent}${paint(style, 'muted', 'Make what this account can:')} hermitbox doctor --fix`,
    `${indent}${paint(style, 'muted', 'Every measurement in full:')} hermitbox doctor --verbose${paint(style, 'muted', ', or --json for scripts')}`,
    '',
  )
  return lines
}
