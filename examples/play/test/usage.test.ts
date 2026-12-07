// SPDX-License-Identifier: Apache-2.0
/** What `hermitbox stats` prints for a usage sample, and how sizes read. */

import { describe, expect, test } from 'bun:test'
import { size, usageLines } from '../public/usage.js'

describe('hermitbox stats', () => {
  test('a full sample reads against its limits', () => {
    expect(
      usageLines({
        cpuSecondsTotal: 1.234,
        cpuLimitMillis: 250,
        memoryWorkingSetBytes: 12 * 1024 * 1024,
        memoryLimitBytes: 256 * 1024 * 1024,
        pids: 3,
        pidsLimit: 128,
      }),
    ).toEqual([
      '  cpu     1.23 s used, limit 0.25 cpu',
      '  memory  12.0 MiB of 256.0 MiB',
      '  pids    3 of 128',
    ])
  })

  test('a value the host did not report is a dash', () => {
    expect(usageLines({ memoryBytes: 512 * 1024 })).toEqual([
      '  cpu     - used, limit -',
      '  memory  512 KiB of -',
      '  pids    - of -',
    ])
  })
})

describe('sizes', () => {
  test('KiB below a MiB, never 0', () => {
    expect(size(10)).toBe('1 KiB')
    expect(size(10 * 1024)).toBe('10 KiB')
    expect(size(3 * 1024 * 1024)).toBe('3.0 MiB')
  })
})
