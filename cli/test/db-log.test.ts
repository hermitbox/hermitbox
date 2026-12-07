// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox db`'s supervisor log stays bounded (`db-log.ts`): its own lines are rate-limited,
 * and the file is cut back to its newest half, from a line's start, once it passes its cap. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MINUTE_MS } from '../../control/src/durations.ts'
import { bound, LINES_PER_MINUTE, LOG_BYTES, trimLog } from '../src/db-log.ts'

test('a log past its cap keeps its newest half, from a whole line', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hermitbox-db-log-')), 'db.log')
  const line = (at: number) => `line ${at} ${'x'.repeat(90)}\n`
  writeFileSync(
    path,
    Array.from({ length: 30000 }, (_, at) => line(at)).join(''),
  )
  expect(statSync(path).size).toBeGreaterThan(LOG_BYTES)
  trimLog(path)
  const kept = readFileSync(path, 'utf8')
  expect(kept.length).toBeLessThanOrEqual(LOG_BYTES / 2)
  expect(kept.startsWith('line ')).toBe(true)
  expect(kept.endsWith(line(29999))).toBe(true)
  // Under the cap, nothing changes.
  trimLog(path)
  expect(readFileSync(path, 'utf8')).toBe(kept)
})

test("the supervisor's own lines are limited to so many a minute", () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hermitbox-db-log-')), 'db.log')
  const real = console.error
  const written: string[] = []
  console.error = (...args: unknown[]) => {
    written.push(args.join(' '))
  }
  let now = 0
  const undo = bound(path, () => now)
  try {
    for (let at = 0; at < 10000; at++) console.error(`flood ${at}`)
    expect(written.length).toBe(LINES_PER_MINUTE)
    now += MINUTE_MS
    console.error('a minute on')
    expect(written.slice(LINES_PER_MINUTE)).toEqual([
      `db: ${10000 - LINES_PER_MINUTE} more lines in the last minute were not written`,
      'a minute on',
    ])
  } finally {
    undo()
    console.error = real
  }
})
