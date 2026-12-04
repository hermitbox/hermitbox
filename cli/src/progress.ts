// SPDX-License-Identifier: AGPL-3.0-only
/** Progress of a long command step, written to stderr: one updating line on a terminal, plain
 * lines a supervisor can log otherwise. It formats and throttles; it never decides what to do. */
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'

/** How often a transfer writes a plain line when stderr is not a terminal. */
const PLAIN_INTERVAL_MS = 5 * SECOND_MS
/** How often a terminal's progress line is redrawn. */
const TERMINAL_INTERVAL_MS = SECOND_MS / 5
/** The span of recent bytes a rate is measured over. */
const RATE_WINDOW_MS = 10 * SECOND_MS

export type Progress = {
  /** A line that stays: a step begins or ends, a retry. */
  note(message: string): void
  /** One file's transfer so far: `bytes` of `total`, where the total is known. */
  transfer(name: string, bytes: number, total?: number): void
}

export const quietProgress: Progress = { note() {}, transfer() {} }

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

/** The line for a transfer: what, how much of how much, how fast, how long is left. */
export function transferLine(
  name: string,
  bytes: number,
  total: number | undefined,
  rate: number | undefined,
) {
  const parts = [
    total
      ? `${formatBytes(bytes)} of ${formatBytes(total)} (${Math.floor((bytes / total) * 100)}%)`
      : formatBytes(bytes),
  ]
  if (rate !== undefined) {
    parts.push(`${formatBytes(Math.round(rate))}/s`)
    if (total && rate > 0 && bytes < total)
      parts.push(
        `about ${formatDuration(((total - bytes) / rate) * SECOND_MS)} left`,
      )
  }
  return `Downloading ${name}: ${parts.join(', ')}`
}

type Output = { isTTY?: boolean; write(text: string): unknown }

/** Progress on `output`, by default stderr, in the form its kind of output reads. */
export function streamProgress(
  output: Output = process.stderr,
  now: () => number = () => performance.now(),
): Progress {
  const terminal = Boolean(output.isTTY)
  let open = false
  let current = ''
  let written = 0
  let samples: [number, number][] = []
  const endLine = () => {
    if (open) output.write('\r\x1b[K')
    open = false
  }
  return {
    note(message) {
      endLine()
      output.write(`${message}\n`)
    },
    transfer(name, bytes, total) {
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
      const line = transferLine(name, bytes, total, rate)
      if (!terminal) {
        output.write(`${line}\n`)
        return
      }
      output.write(`\r\x1b[K${line}`)
      open = !finished
      if (finished) output.write('\n')
    },
  }
}
