// SPDX-License-Identifier: AGPL-3.0-only
/** How the CLI looks on a terminal: the design system's terminal tokens and its pixel logo,
 * read from the design system's own files, and the one decision of whether an output gets
 * them. A stream that is not a terminal, `TERM=dumb` and `NO_COLOR` get plain text. Not for
 * what a command says: callers choose the words, this only draws them. */
import tokens from '../../site/public/design-system/tokens.css' with {
  type: 'text',
}
import { art } from '../../site/src/agent.ts'
/** The design system's ASCII crab (`project/assets/Illustrations/ascii-crab.txt`), vendored
 * unchanged: the logo for a terminal that can't draw the pixel art. */
import crab from './ascii-crab.txt' with { type: 'text' }

/** One of the design system's `--term-*` colours, as `#rrggbb`. */
function token(name: string) {
  const value = new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6});`).exec(tokens)?.[1]
  if (!value) throw new Error(`The design system has no --${name} token`)
  return value
}
/** The terminal tokens; text that needs no accent keeps the terminal's own colour, since the
 * design system's ink is drawn for its dark terminal and a person's may be light. */
export const palette = {
  prompt: token('term-prompt'),
  claw: token('term-claw'),
  box: token('term-box'),
  ok: token('term-ok'),
  error: token('term-error'),
  muted: token('term-muted'),
} as const
export type Tone = keyof typeof palette

type Stream = { isTTY?: boolean; columns?: number }
export type Style = {
  /** A terminal that can redraw a line and wants words for a person, not records. */
  live: boolean
  color: 'none' | '16' | '256' | 'truecolor'
  width: number
  /** A terminal at all, `TERM=dumb` included: it gets the plain crab. */
  tty?: boolean
  /** The locale can show the pixel logo's half blocks. */
  unicode?: boolean
}
export function styleFor(
  stream: Stream,
  env: Record<string, string | undefined> = process.env,
): Style {
  const live = Boolean(stream.isTTY) && env.TERM !== 'dumb'
  // no-color.org: present and not empty.
  const color = !live || env.NO_COLOR ? 'none' : depth(env)
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  return {
    live,
    color,
    width: stream.columns || 80,
    tty: Boolean(stream.isTTY),
    unicode: /utf-?8/i.test(locale),
  }
}
/** The TERM these terminals set for themselves, each 24-bit: ssh carries TERM to a server but not
 * COLORTERM, so over ssh their name is all a program sees. From each one's documentation: Ghostty,
 * kitty, Alacritty, foot and WezTerm's own terminfo. A name ending in `-direct` is ncurses' own
 * convention for a 24-bit entry. */
const TRUECOLOR_TERMS =
  /^(xterm-ghostty|xterm-kitty|alacritty|foot|wezterm)$|-direct$/
function depth(env: Record<string, string | undefined>) {
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')) return 'truecolor'
  if (TRUECOLOR_TERMS.test(env.TERM ?? '')) return 'truecolor'
  return /256/.test(env.TERM ?? '') ? '256' : '16'
}

const rgb = (hex: string) =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [
    number,
    number,
    number,
  ]
/** The xterm 256-colour index nearest `hex`: its 6×6×6 cube or its grey ramp. */
function xterm(hex: string) {
  const [r, g, b] = rgb(hex)
  const levels = [0, 95, 135, 175, 215, 255]
  const step = (v: number) =>
    v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40)
  const [cr, cg, cb] = [step(r), step(g), step(b)] as [number, number, number]
  const cube = [levels[cr], levels[cg], levels[cb]] as number[]
  const grey = Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)))
  const shade = 8 + grey * 10
  const distance = (c: number[]) =>
    (c[0]! - r) ** 2 + (c[1]! - g) ** 2 + (c[2]! - b) ** 2
  return distance(cube) <= distance([shade, shade, shade])
    ? 16 + 36 * cr + 6 * cg + cb
    : 232 + grey
}
/** The SGR parameters that set `hex` as the foreground (38) or background (48). */
function sgr(style: Style, hex: string, layer: 38 | 48) {
  if (style.color === 'truecolor') return `${layer};2;${rgb(hex).join(';')}`
  if (style.color === '16') return String(basic(hex) + (layer === 48 ? 10 : 0))
  return `${layer};5;${xterm(hex)}`
}
/** The xterm colours of the 16 basic ANSI codes, in code order: 30–37, then 90–97. */
const BASIC = [
  [0, 0, 0],
  [205, 0, 0],
  [0, 205, 0],
  [205, 205, 0],
  [0, 0, 238],
  [205, 0, 205],
  [0, 205, 205],
  [229, 229, 229],
  [127, 127, 127],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [92, 92, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
]
/** The basic foreground code (30–37, 90–97) nearest `hex`. */
function basic(hex: string) {
  const [r, g, b] = rgb(hex)
  // A coloured token keeps a colour: black, white and the greys stand only for greys.
  const saturated = Math.max(r, g, b) - Math.min(r, g, b) > 64
  let best = 0
  let nearest = Number.POSITIVE_INFINITY
  for (const [index, [cr, cg, cb]] of BASIC.entries()) {
    if (saturated && [0, 7, 8, 15].includes(index)) continue
    const distance =
      ((cr as number) - r) ** 2 +
      ((cg as number) - g) ** 2 +
      ((cb as number) - b) ** 2
    if (distance < nearest) {
      nearest = distance
      best = index
    }
  }
  return best < 8 ? 30 + best : 82 + best
}
/** `text` in `tone`, bold where asked; unchanged without colour. */
export function paint(
  style: Style,
  tone: Tone | undefined,
  text: string,
  bold = false,
) {
  if (style.color === 'none' || (!tone && !bold) || !text) return text
  const codes = [bold ? '1' : '', tone ? sgr(style, palette[tone], 38) : '']
  return `\x1b[${codes.filter(Boolean).join(';')}m${text}\x1b[0m`
}

/** The logo's pixels, row by row: a colour, `ink` for the terminal's own colour, or none. */
function pixels() {
  const [, width = 0, height = 0] =
    /viewBox="0 0 (\d+) (\d+)"/.exec(art.logo)?.map(Number) ?? []
  const grid: (string | undefined)[][] = Array.from({ length: height }, () =>
    Array(width).fill(undefined),
  )
  for (const [, fill, path] of art.logo.matchAll(
    /<path fill="([^"]+)" d="([^"]+)"/g,
  ))
    for (const [, x, y, run] of (path as string).matchAll(
      /M(\d+) (\d+)h(\d+)/g,
    ))
      for (let i = 0; i < Number(run); i++)
        (grid[Number(y)] as (string | undefined)[])[Number(x) + i] =
          fill === 'currentColor' ? 'ink' : fill
  return grid
}
/** The columns the crab's mark takes before the wordmark starts. */
const MARK_COLUMNS = 16

/** The logo as terminal lines. A terminal with 256 colours or more and a UTF-8 locale gets the
 * pixel logo, two pixel rows to a line in half blocks, and the mark alone where it is narrower
 * than the wordmark. Any other terminal gets the ASCII crab with the word beside it, in colour
 * where it has any. Output that is not a terminal gets nothing. `mark` leaves the word out. */
export function logo(style: Style, indent = 2, mark = false) {
  if (!style.tty && !style.live) return []
  const pixel =
    (style.color === 'truecolor' || style.color === '256') &&
    style.unicode !== false
  if (!pixel) return asciiCrab(style, indent, mark)
  const grid = pixels()
  const wide = grid[0]?.length ?? 0
  // The 79-column lockup fits an 80-column terminal by giving up its indent.
  const full = !mark && wide < style.width
  const margin = full ? Math.min(indent, style.width - 1 - wide) : indent
  const columns = full ? wide : MARK_COLUMNS
  const lines: string[] = []
  for (let y = 0; y < grid.length; y += 2) {
    let line = ' '.repeat(margin)
    for (let x = 0; x < columns; x++)
      line += cell(style, grid[y]?.[x], grid[y + 1]?.[x])
    lines.push(`${line.trimEnd()}\x1b[0m`)
  }
  return lines
}
/** One character cell: `top` and `bottom` pixels with the upper or lower half block. */
function cell(style: Style, top?: string, bottom?: string) {
  const fg = (c: string) => (c === 'ink' ? '39' : sgr(style, c, 38))
  const bg = (c: string) => sgr(style, c, 48)
  if (!top && !bottom) return '\x1b[0m '
  if (top === bottom) return `\x1b[0;${fg(top as string)}m█`
  if (!bottom) return `\x1b[0;${fg(top as string)}m▀`
  if (!top) return `\x1b[0;${fg(bottom)}m▄`
  // The terminal's own colour can only be a foreground, so it takes the half it is in.
  if (bottom === 'ink') return `\x1b[0;${fg(bottom)};${bg(top)}m▄`
  return `\x1b[0;${fg(top)};${bg(bottom)}m▀`
}

/** Where the crab's parts are, by line and column: its claw right of the box, its body and `>_`
 * in coral, the box itself in kraft, as the design system's Terminal component colours them. */
function crabTone(line: number, column: number): Tone {
  if (column >= 18) return 'claw'
  if (line >= 1 && column >= 9) return 'prompt'
  if (line === 1 && (column === 4 || column === 5)) return 'prompt'
  return 'box'
}
function asciiCrab(style: Style, indent: number, mark: boolean) {
  const lines = crab.replace(/\n$/, '').split('\n')
  return lines.map((text, line) => {
    let out = ' '.repeat(Math.max(0, indent - 2))
    for (const [column, char] of [...text].entries())
      out += char === ' ' ? char : paint(style, crabTone(line, column), char)
    return !mark && line === 2
      ? `${out}${' '.repeat(26 - text.length)}${paint(style, undefined, 'hermitbox', true)}`
      : out
  })
}
