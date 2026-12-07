// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Keeps `hermitbox db`'s supervisor log (`db.log`) bounded. Another account on the machine can
 * connect to a database's port, and whatever a connection makes the supervisor or a library in it
 * print goes to that log, so nothing a client does may grow it without end. `bound` passes at
 * most `LINES_PER_MINUTE` of the process's own lines a minute and counts the rest; whenever the
 * file passes `LOG_BYTES`, by those lines or a backend's, it is cut back to its newest half, in
 * place, so a descriptor that appends to it keeps working. Not for what the log says.
 */
import { closeSync, openSync, readSync, statSync, writeFileSync } from 'node:fs'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'

/** The most the log holds; past it, it keeps its newest half. */
export const LOG_BYTES = 1024 * 1024
/** The supervisor's own lines a minute, past which the rest of the minute's are counted. */
export const LINES_PER_MINUTE = 60
/** How often the log is measured, for what backends write to it directly. */
const TRIM_EVERY_MS = 10 * SECOND_MS

/** Cuts the log at `path` back to its newest half, from a line's start, once it is past `max`. */
export function trimLog(path: string, max = LOG_BYTES) {
  let size: number
  try {
    size = statSync(path).size
  } catch {
    return
  }
  if (size <= max) return
  const keep = Math.floor(max / 2)
  const tail = Buffer.alloc(keep)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, tail, 0, keep, size - keep)
  } finally {
    closeSync(fd)
  }
  const line = tail.indexOf(0x0a)
  writeFileSync(path, line < 0 ? tail : tail.subarray(line + 1))
}

/** Bounds what this process writes to the log at `path`, and the file itself, until `undo`. */
export function bound(path: string, now = Date.now) {
  const original = {
    error: console.error,
    warn: console.warn,
    log: console.log,
  }
  let windowStart = now()
  let lines = 0
  let dropped = 0
  const limited =
    (write: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      const at = now()
      if (at - windowStart >= MINUTE_MS) {
        if (dropped)
          original.error(
            `db: ${dropped} more lines in the last minute were not written`,
          )
        windowStart = at
        lines = 0
        dropped = 0
      }
      if (lines >= LINES_PER_MINUTE) {
        dropped++
        return
      }
      lines++
      write(...args)
      trimLog(path)
    }
  console.error = limited(original.error)
  console.warn = limited(original.warn)
  console.log = limited(original.log)
  trimLog(path)
  const timer = setInterval(() => trimLog(path), TRIM_EVERY_MS)
  timer.unref()
  return function undo() {
    clearInterval(timer)
    Object.assign(console, original)
  }
}
