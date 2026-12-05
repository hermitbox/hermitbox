// SPDX-License-Identifier: AGPL-3.0-only
/** How the CLI looks on a terminal: the design system's terminal tokens and its pixel logo,
 * read from the design system's own files, and the one decision of whether an output gets
 * them. A stream that is not a terminal, `TERM=dumb` and `NO_COLOR` get plain text. Not for
 * what a command says: callers choose the words, this only draws them. */
import tokens from '../../site/public/design-system/tokens.css' with {
  type: 'text',
}
import { art } from '../../site/src/agent.ts'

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
  color: 'none' | '256' | 'truecolor'
  width: number
}
export function styleFor(
  stream: Stream,
  env: Record<string, string | undefined> = process.env,
): Style {
  const live = Boolean(stream.isTTY) && env.TERM !== 'dumb'
  // no-color.org: present and not empty.
  const color = !live || env.NO_COLOR ? 'none' : depth(env)
  return { live, color, width: stream.columns || 80 }
}
function depth(env: Record<string, string | undefined>) {
  return /^(truecolor|24bit)$/i.test(env.COLORTERM ?? '') ? 'truecolor' : '256'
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
  return style.color === 'truecolor'
    ? `${layer};2;${rgb(hex).join(';')}`
    : `${layer};5;${xterm(hex)}`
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

/** The logo as terminal lines, two pixel rows to a line in half blocks, or nothing without
 * colour. A terminal narrower than the wordmark gets the mark alone. */
export function logo(style: Style, indent = 2) {
  if (style.color === 'none') return []
  const grid = pixels()
  const full = (grid[0]?.length ?? 0) + indent < style.width
  const columns = full ? (grid[0]?.length ?? 0) : MARK_COLUMNS
  const lines: string[] = []
  for (let y = 0; y < grid.length; y += 2) {
    let line = ' '.repeat(indent)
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
