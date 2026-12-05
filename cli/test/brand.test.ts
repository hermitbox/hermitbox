// SPDX-License-Identifier: AGPL-3.0-only
/** The terminal's look: colour only where a person reads a terminal that wants it, the design
 * system's own tokens and art, and a summary that names what is off and what turns it on. */
import { expect, test } from 'bun:test'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import tokens from '../../site/public/design-system/tokens.css' with {
  type: 'text',
}
import { logo, paint, palette, styleFor } from '../src/brand.ts'
import { announce, summaryLines } from '../src/up-summary.ts'

const plain = (text: string) => Bun.stripANSI(text)

test('colour and art need a terminal, a TERM that is not dumb and no NO_COLOR', () => {
  const tty = { isTTY: true, columns: 120 }
  const env = { TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  expect(styleFor(tty, env)).toEqual({
    live: true,
    color: 'truecolor',
    width: 120,
  })
  expect(styleFor(tty, { TERM: 'xterm' }).color).toBe('256')
  expect(styleFor(tty, { ...env, NO_COLOR: '1' })).toMatchObject({
    live: true,
    color: 'none',
  })
  // no-color.org: an empty NO_COLOR asks for nothing.
  expect(styleFor(tty, { ...env, NO_COLOR: '' }).color).toBe('truecolor')
  expect(styleFor(tty, { ...env, TERM: 'dumb' })).toMatchObject({
    live: false,
    color: 'none',
  })
  expect(styleFor({ isTTY: false }, env)).toMatchObject({
    live: false,
    color: 'none',
  })
  const none = styleFor({ isTTY: false }, env)
  expect(paint(none, 'ok', 'done', true)).toBe('done')
  expect(logo(none)).toEqual([])
})

test('the palette is the design system terminal tokens, unchanged', () => {
  for (const [tone, hex] of Object.entries(palette))
    expect(tokens).toContain(`--term-${tone}: ${hex};`)
  const style = { live: true, color: 'truecolor' as const, width: 80 }
  expect(paint(style, 'ok', 'on')).toBe(
    `\x1b[${['38', '2', ...[1, 3, 5].map((at) => Number.parseInt(palette.ok.slice(at, at + 2), 16))].join(';')}mon\x1b[0m`,
  )
})

test('the logo is drawn in half blocks, whole on a wide terminal and the mark alone on a narrow one', () => {
  const wide = logo({ live: true, color: 'truecolor', width: 100 })
  const narrow = logo({ live: true, color: '256', width: 60 })
  // Twelve rows of pixels, two to a line.
  expect(wide).toHaveLength(6)
  expect(narrow).toHaveLength(6)
  expect(Math.max(...wide.map((line) => plain(line).length))).toBeGreaterThan(
    70,
  )
  expect(
    Math.max(...narrow.map((line) => plain(line).trimEnd().length)),
  ).toBeLessThanOrEqual(18)
  expect(narrow.join('')).toContain('\x1b[0;38;5;')
})

test('the banner goes to a terminal only', () => {
  const written: string[] = []
  const write = (text: string) => written.push(text)
  announce('user', 'x86_64', { isTTY: false, write })
  expect(written).toEqual([])
  const previous = process.env.NO_COLOR
  process.env.NO_COLOR = '1'
  try {
    announce('user', 'x86_64', { isTTY: true, columns: 100, write })
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = previous
  }
  expect(written.join('')).toBe(
    `\n  Hermitbox ${HERMITBOX_VERSION} · user preset · x86_64\n\n`,
  )
})

test('the summary names what runs, what is off with what turns it on, and the next command', () => {
  const action = 'Run Hermitbox on the engine host'
  const lines = summaryLines(
    {
      version: '1.2.3',
      preset: 'user',
      apiUrl: 'http://127.0.0.1:7331',
      tiers: ['process', 'wasm'],
      probe: {
        tiers: {
          process: { state: 'on', evidence: '', action: 'No action needed' },
          wasm: { state: 'on', evidence: '', action: 'No action needed' },
          container: { state: 'off', evidence: 'no engine', action },
          gvisor: { state: 'off', evidence: 'no engine', action },
          vm: { state: 'off', evidence: 'no kvm', action: 'Grant /dev/kvm' },
        },
      },
      limits: { state: 'off', action: 'Delegate the cgroup' },
      credentialPath: '/home/someone/.config/hermitbox/client.json',
      supervision: 'systemctl --user status hermitbox',
      caution: 'Process sandboxes share your user.',
      next: ['~/.local/bin/hermitbox run -- echo hello'],
    },
    { live: false, color: 'none', width: 100 },
  ).join('\n')
  expect(lines).toContain('● Hermitbox 1.2.3 is running')
  expect(lines).toContain('API           http://127.0.0.1:7331')
  expect(lines).toContain('Preset        user, an ordinary user, no root')
  expect(lines).toContain('Sandboxes     process, wasm')
  // Tiers one action would turn on are named together, with the action once.
  expect(lines).toContain('Off           container, gvisor')
  expect(lines.split(action)).toHaveLength(2)
  expect(lines).toContain('vm')
  expect(lines).toContain('To turn on: Grant /dev/kvm')
  expect(lines).toContain('Delegate the cgroup')
  expect(lines).toContain('! Process sandboxes share your user.')
  expect(lines).toContain('$ ~/.local/bin/hermitbox run -- echo hello')
  expect(lines).toContain('hermitbox doctor')
  expect(lines).not.toContain('\x1b[')
})
