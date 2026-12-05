// SPDX-License-Identifier: AGPL-3.0-only
/** What `hermitbox up` tells a person at a terminal: the logo and release before the steps, and
 * after them a short account of what runs, what is off and what would turn it on, and the
 * command to try next. Output that is not a terminal keeps the JSON record a script reads; this
 * module only draws the terminal's words and never measures or decides anything. */
import { HOST_MACHINE } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import type { HostProbe } from '../../deploy/host-probe.ts'
import { logo, paint, type Style, styleFor } from './brand.ts'

/** What a preset means, in a few words. */
const PRESET_MEANING: Record<string, string> = {
  user: 'an ordinary user, no root',
  container: 'inside this container',
  server: 'root with systemd',
}

/** The logo and the release, on stderr before the first step, where a person is watching. */
export function announce(
  preset: string,
  architecture: string = HOST_MACHINE,
  output: {
    isTTY?: boolean
    columns?: number
    write(text: string): unknown
  } = process.stderr,
) {
  const style = styleFor(output)
  if (!style.live) return
  const art = logo(style)
  const title = art.length
    ? ''
    : `  ${paint(style, undefined, 'Hermitbox', true)} `
  const facts = [HERMITBOX_VERSION, `${preset} preset`, architecture].join(
    ' · ',
  )
  output.write(
    `\n${art.map((line) => `${line}\n`).join('')}${art.length ? '\n' : ''}` +
      `${title}${paint(style, 'muted', art.length ? `  ${facts}` : facts)}\n\n`,
  )
}

export type Summary = {
  version: string
  preset: string
  apiUrl: string
  /** The tiers sandboxes can use here. */
  tiers: string[]
  /** The measured tiers, for what is off and what turns it on. */
  probe: Pick<HostProbe, 'tiers'>
  /** Process memory and CPU limits, where the process tier runs. */
  limits?: { state: string; action?: string }
  credentialPath: string
  supervision: string
  /** A caution a person should read before the first sandbox. */
  caution?: string
  /** The commands to run next, in order. */
  next: string[]
}

/** `text` broken at spaces into lines no wider than `width`. */
function wrap(text: string, width: number) {
  const lines: string[] = []
  let current = ''
  for (const word of text.split(' ')) {
    if (current && current.length + 1 + word.length > width) {
      lines.push(current)
      current = word
    } else current = current ? `${current} ${word}` : word
  }
  if (current) lines.push(current)
  return lines
}

/** The summary as terminal lines for `style`. */
export function summaryLines(summary: Summary, style: Style) {
  const label = 14
  const indent = 4
  const room = Math.max(30, Math.min(style.width, 100) - indent - label - 1)
  const lines: string[] = ['']
  const row = (name: string, value: string, tone?: 'muted') => {
    const [first = '', ...rest] = wrap(value, room)
    lines.push(
      `${' '.repeat(indent)}${paint(style, 'muted', name.padEnd(label))}${paint(style, tone, first)}`,
      ...rest.map(
        (more) => `${' '.repeat(indent + label)}${paint(style, tone, more)}`,
      ),
    )
  }
  lines.push(
    `  ${paint(style, 'ok', '●')} ${paint(style, undefined, `Hermitbox ${summary.version} is running`, true)}`,
    '',
  )
  row('API', summary.apiUrl)
  const meaning = PRESET_MEANING[summary.preset]
  row('Preset', meaning ? `${summary.preset}, ${meaning}` : summary.preset)
  row('Sandboxes', summary.tiers.join(', ') || 'none')
  // Tiers that one action would turn on are named together, with that action once.
  const off = new Map<string, string[]>()
  for (const [tier, measured] of Object.entries(summary.probe.tiers))
    if (measured.state !== 'on' && !summary.tiers.includes(tier))
      off.set(measured.action, [...(off.get(measured.action) ?? []), tier])
  let heading = 'Off'
  for (const [action, tiers] of off) {
    lines.push('')
    row(heading, tiers.join(', '))
    row('', `To turn on: ${action}`, 'muted')
    heading = ''
  }
  if (summary.limits && summary.limits.state !== 'on') {
    lines.push('')
    row('Limits', `process memory and CPU limits are ${summary.limits.state}`)
    if (summary.limits.action) row('', summary.limits.action, 'muted')
  }
  lines.push('')
  row('Runs', summary.supervision, 'muted')
  row('Credentials', summary.credentialPath, 'muted')
  if (summary.caution)
    lines.push(
      '',
      ...wrap(summary.caution, Math.min(style.width, 100) - 6).map(
        (text, index) => `  ${paint(style, 'box', index ? ' ' : '!')} ${text}`,
      ),
    )
  lines.push('', `  ${paint(style, undefined, 'Next', true)}`)
  for (const command of summary.next)
    lines.push(`    ${paint(style, 'prompt', '$', true)} ${command}`)
  lines.push(
    '',
    `  ${paint(style, 'muted', 'Every capability, and what would turn it on:')} hermitbox doctor`,
    '',
  )
  return lines
}

/** Write the summary for a person on a terminal's stdout; false when stdout is not one, and the
 * caller writes its record. */
export function printSummary(
  summary: Summary,
  output: { isTTY?: boolean; columns?: number } = process.stdout,
) {
  const style = styleFor(output)
  if (!output.isTTY) return false
  console.log(summaryLines(summary, style).join('\n'))
  return true
}
