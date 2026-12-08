// SPDX-License-Identifier: AGPL-3.0-only
/** Progress of a long command, written to stderr. On a terminal a person reads it: each step
 * has one live line with a spinner, a bar where the share done is known and its time, and
 * leaves a checked line behind. Anywhere else a supervisor logs it: plain lines, a step's name
 * when it begins and a transfer's figures every few seconds. It formats and throttles; it
 * never decides what to do. */
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { paint, type Style, styleFor, type Tone } from './brand.ts'

/** How often a transfer writes a plain line when stderr is not a terminal. */
const PLAIN_INTERVAL_MS = 5 * SECOND_MS
/** How often a terminal's progress line is redrawn by new figures. */
const TERMINAL_INTERVAL_MS = SECOND_MS / 5
/** How often a terminal's spinner turns while a step waits. */
const SPINNER_INTERVAL_MS = SECOND_MS / 12
/** The span of recent bytes a rate is measured over. */
const RATE_WINDOW_MS = 10 * SECOND_MS
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
const BAR_CELLS = 20
/** The column a finished step's time ends on, where the terminal is that wide. */
const TIME_COLUMN = 64

/** One step of a command, from when it begins until it is done or fails. */
export type Step = {
  /** How far it is, from 0 to 1 where that is known, and what it is doing now. */
  advance(fraction: number | undefined, detail?: string): void
  /** The step finished; `detail` says what it came to. */
  done(detail?: string): void
  /** The step stopped short; whoever threw says why. */
  fail(): void
}
export type Progress = {
  /** A line that stays: a retry, a resumed transfer. */
  note(message: string): void
  /** A step begins: `title` while it runs, `finished` once it is done. */
  step(title: string, finished: string): Step
  /** One file's transfer so far: `bytes` of `total`, where the total is known. A terminal
   * shows `label` in place of the file's name. */
  transfer(name: string, bytes: number, total?: number, label?: string): void
  /** A transfer finished: `bytes` arrived in `ms`. */
  transferred(name: string, bytes: number, ms: number, label?: string): void
}

const noop = () => undefined
const quietStep: Step = { advance: noop, done: noop, fail: noop }
export const quietProgress: Progress = {
  note: noop,
  step: () => quietStep,
  transfer: noop,
  transferred: noop,
}

export function formatBytes(bytes: number) {
  const units = ['B', 'kB', 'MB', 'GB'] as const
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`
}

export function formatDuration(ms: number) {
  if (ms < MINUTE_MS) return `${Math.max(1, Math.round(ms / SECOND_MS))} s`
  if (ms < HOUR_MS) return `${Math.round(ms / MINUTE_MS)} min`
  const hours = Math.floor(ms / HOUR_MS)
  return `${hours} h ${Math.round((ms - hours * HOUR_MS) / MINUTE_MS)} min`
}
/** A step's time: tenths of a second while that is worth reading. */
export function stepDuration(ms: number) {
  return ms < 10 * SECOND_MS
    ? `${(ms / SECOND_MS).toFixed(1)} s`
    : formatDuration(ms)
}

/** A transfer's figures: how much of how much, how fast, how long is left. */
function transferFigures(
  bytes: number,
  total: number | undefined,
  rate: number | undefined,
  terminal: boolean,
) {
  const parts = [
    total
      ? terminal
        ? `${formatBytes(bytes)} of ${formatBytes(total)}`
        : `${formatBytes(bytes)} of ${formatBytes(total)} (${Math.floor((bytes / total) * 100)}%)`
      : formatBytes(bytes),
  ]
  if (rate !== undefined) {
    parts.push(`${formatBytes(Math.round(rate))}/s`)
    if (total && rate > 0 && bytes < total)
      parts.push(
        `about ${formatDuration(((total - bytes) / rate) * SECOND_MS)} left`,
      )
  }
  return parts
}
/** The plain line for a transfer. */
export function transferLine(
  name: string,
  bytes: number,
  total: number | undefined,
  rate: number | undefined,
) {
  return `Downloading ${name}: ${transferFigures(bytes, total, rate, false).join(', ')}`
}

type Output = {
  isTTY?: boolean
  columns?: number
  write(text: string): unknown
}
/** A piece of a terminal line and its tone. */
type Piece = [text: string, tone?: Tone, bold?: boolean]

/** A terminal line of `pieces`, cut to the terminal's width so a redraw never wraps. */
function line(style: Style, pieces: Piece[]) {
  let room = Math.max(20, style.width - 1)
  let text = ''
  for (const [words, tone, bold] of pieces) {
    if (room <= 0) break
    const shown =
      [...words].length > room
        ? `${[...words].slice(0, room - 1).join('')}…`
        : words
    room -= [...shown].length
    text += paint(style, tone, shown, bold)
  }
  return text
}
function bar(fraction: number): Piece[] {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * BAR_CELLS)
  return [
    ['━'.repeat(filled), 'box'],
    ['─'.repeat(BAR_CELLS - filled), 'muted'],
    [` ${String(Math.floor(fraction * 100)).padStart(3)}%`],
  ]
}

/** What a terminal shows now: a step or a transfer. */
type Live = {
  title: string
  started: number
  fraction?: number
  detail?: string
}

/** Progress on `output`, in the form its kind of output reads. Without one, the command's
 * single progress on stderr, so a terminal has one live line at a time. */
export function streamProgress(
  output?: Output,
  now: () => number = () => performance.now(),
  env: Record<string, string | undefined> = process.env,
  animate = false,
): Progress {
  if (!output) {
    shared ??= streamProgress(process.stderr, now, env, true)
    return shared
  }
  const style = () => styleFor(output, env)
  const terminal = style().live
  let live: Live | undefined
  let frame = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let current = ''
  let written = 0
  let samples: [number, number][] = []
  const draw = () => {
    if (!live) return
    const s = style()
    const elapsed = now() - live.started
    const pieces: Piece[] = [
      ['  '],
      [SPINNER[frame % SPINNER.length] as string, 'prompt'],
      [` ${live.title}  `],
      ...(live.fraction === undefined ? [] : bar(live.fraction)),
      [live.detail ? `  ${live.detail}` : '', 'muted'],
      [elapsed >= SECOND_MS ? `  ${formatDuration(elapsed)}` : '', 'muted'],
    ]
    output.write(`\r\x1b[K${line(s, pieces)}`)
  }
  const begin = (next: Live, shown = true) => {
    live = next
    if (animate && !timer) {
      timer = setInterval(() => {
        frame++
        draw()
      }, SPINNER_INTERVAL_MS)
      timer.unref?.()
    }
    if (shown) draw()
  }
  const end = () => {
    if (live) output.write('\r\x1b[K')
    live = undefined
    clearInterval(timer)
    timer = undefined
  }
  /** A line that stays: a mark, what happened, a detail, and the time it took at the column
   * every step's time ends on. */
  const settle = (
    tone: Tone,
    mark: string,
    title: string,
    detail = '',
    time = '',
  ) => {
    const s = style()
    const left = `  ${mark} ${title}${detail ? `  ${detail}` : ''}`
    const gap = Math.max(
      2,
      Math.min(TIME_COLUMN, s.width - 1) - [...left].length - time.length,
    )
    output.write(
      `${line(s, [
        ['  '],
        [mark, tone],
        [` ${title}`],
        [detail ? `  ${detail}` : '', 'muted'],
        [time ? `${' '.repeat(gap)}${time}` : '', 'muted'],
      ])}\n`,
    )
  }
  if (output === process.stderr)
    interruptShared = () => {
      const stopped = live
      end()
      if (stopped) settle('error', '✗', stopped.title)
    }
  return {
    note(message) {
      if (!terminal) {
        output.write(`${message}\n`)
        return
      }
      const paused = live
      end()
      settle('muted', '·', message)
      if (paused) begin(paused)
    },
    step(title, finished) {
      if (!terminal) {
        output.write(`${title}\n`)
        return quietStep
      }
      end()
      const started = now()
      begin({ title, started })
      let open = true
      return {
        advance(fraction, detail) {
          if (!open || !live) return
          live.fraction = fraction
          live.detail = detail
          const time = now()
          if (time - written < TERMINAL_INTERVAL_MS && fraction !== 1) return
          written = time
          draw()
        },
        done(detail) {
          if (!open) return
          open = false
          end()
          settle('ok', '✓', finished, detail, stepDuration(now() - started))
        },
        fail() {
          if (!open) return
          open = false
          end()
          settle('error', '✗', title, '', stepDuration(now() - started))
        },
      }
    },
    transfer(name, bytes, total, label = name) {
      const time = now()
      if (name !== current) {
        current = name
        samples = []
        written = Number.NEGATIVE_INFINITY
      }
      // A resumed or restarted transfer starts its rate again.
      const last = samples.at(-1)
      if (last && bytes < last[1]) samples = []
      samples.push([time, bytes])
      samples = samples.filter(([at]) => time - at <= RATE_WINDOW_MS)
      const first = samples[0] as [number, number]
      const span = time - first[0]
      const rate =
        span >= SECOND_MS ? ((bytes - first[1]) / span) * SECOND_MS : undefined
      const finished = total !== undefined && bytes >= total
      const interval = terminal ? TERMINAL_INTERVAL_MS : PLAIN_INTERVAL_MS
      if (!finished && time - written < interval) return
      written = time
      if (!terminal) {
        output.write(`${transferLine(name, bytes, total, rate)}\n`)
        return
      }
      if (!live) begin({ title: `Downloading ${label}`, started: time }, false)
      const shown = live as Live
      shown.fraction = total ? bytes / total : undefined
      shown.detail = transferFigures(bytes, total, rate, true).join(' · ')
      draw()
    },
    transferred(name, bytes, ms, label = name) {
      current = ''
      if (!terminal) {
        output.write(
          `Downloaded ${name} (${formatBytes(bytes)} in ${formatDuration(ms)})\n`,
        )
        return
      }
      end()
      settle(
        'ok',
        '✓',
        `Downloaded ${label}`,
        formatBytes(bytes),
        stepDuration(ms),
      )
    },
  }
}

let shared: Progress | undefined
let interruptShared: (() => void) | undefined
/** End stderr's live line, marking its step failed, before an error is printed. */
export function interruptProgress() {
  interruptShared?.()
}
