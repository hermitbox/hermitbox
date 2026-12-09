// SPDX-License-Identifier: AGPL-3.0-only
/** `ledger.ts` and `limits.ts`: the counts the Gate decides from, and the variables they read. */
import { expect, test } from 'bun:test'
import { DAY_S } from '../../../control/src/durations.ts'
import { prune, refuseAwake, refuseUrl } from '../src/ledger.ts'
import { DEFAULT_LIMITS, readLimits } from '../src/limits.ts'

const limits = {
  ...DEFAULT_LIMITS,
  awake: 2,
  perAddress: 2,
  hourly: 3,
  urls: 4,
}

test('URLs are refused per address, per hour and when all are kept', () => {
  const made = (address: string) => ({ at: 0, address })
  expect(
    refuseUrl({ made: [made('a')], urls: {}, awake: {} }, limits, 'a'),
  ).toBeNull()
  expect(
    refuseUrl(
      { made: [made('a'), made('a')], urls: {}, awake: {} },
      limits,
      'a',
    ),
  ).toContain('One address')
  expect(
    refuseUrl(
      { made: [made('b'), made('c'), made('d')], urls: {}, awake: {} },
      limits,
      'a',
    ),
  ).toContain('an hour')
  expect(
    refuseUrl(
      { made: [], urls: { a: 1, b: 1, c: 1, d: 1 }, awake: {} },
      limits,
      'a',
    ),
  ).toContain('at once')
})

test('a wake past the awake cap says how long until one sleeps; its own lease never counts', () => {
  const ledger = { made: [], urls: {}, awake: { x: 31_000, y: 50_000 } }
  expect(refuseAwake(ledger, limits, 1_000, 'z')).toContain('within 30 s')
  expect(refuseAwake(ledger, limits, 1_000, 'x')).toBeNull()
})

test('ended URLs, leases and old records are dropped', () => {
  const pruned = prune(
    { made: [{ at: 0, address: 'a' }], urls: { a: 5, b: 50 }, awake: { x: 5 } },
    limits,
    limits.windowMs + 10,
  )
  expect(pruned).toEqual({ made: [], urls: {}, awake: {} })
})

test('a variable lowers a lifetime but never raises it past a day and a week', () => {
  const read = readLimits({
    MCP_AWAKE: '6',
    MCP_KEEP_S: String(3 * DAY_S),
    MCP_IDLE_S: 'soon',
  })
  expect(read.awake).toBe(6)
  expect(read.keepS).toBe(DAY_S)
  expect(read.idleS).toBe(DEFAULT_LIMITS.idleS)
})
