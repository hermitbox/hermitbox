/** Tests of the demo's bounds from its variables, and of a database's deadlines. */
import { expect, test } from 'bun:test'
import { DAY_MS, MINUTE_MS } from '../../../control/src/durations.ts'
import { bounds, deadlines, limits, renewed } from '../src/limits.ts'
import { password } from '../src/password.ts'

test('each bound takes its variable when it is a positive whole number', () => {
  const b = bounds({ POSTGRES_AWAKE: '2', POSTGRES_LIVE: 'lots' })
  expect(b.awake).toBe(2)
  expect(b.live).toBe(40)
  expect(bounds({ POSTGRES_ADDRESS: '-1' }).address).toBe(3)
  expect(bounds({ POSTGRES_MAX_AGE_DAYS: '1' }).maxAgeMs).toBe(DAY_MS)
})

test('a new database is deleted a day after it was made unless used, or at its maximum age', () => {
  expect(deadlines(0, 3 * DAY_MS)).toEqual({
    expiresAt: limits.lifetimeMs,
    maxAt: 3 * DAY_MS,
  })
  expect(deadlines(0, MINUTE_MS).expiresAt).toBe(MINUTE_MS)
})

test('a use moves the deadline, at most once a minute and never past the maximum age', () => {
  const meta = { expiresAt: DAY_MS, maxAt: 3 * DAY_MS, renewedAt: 0 }
  expect(renewed(meta, MINUTE_MS - 1)).toBeUndefined()
  expect(renewed(meta, DAY_MS / 2)).toEqual({
    renewedAt: DAY_MS / 2,
    expiresAt: DAY_MS + DAY_MS / 2,
  })
  expect(renewed(meta, 2.5 * DAY_MS)?.expiresAt).toBe(3 * DAY_MS)
})

test('a password is 24 letters and digits, different each time', () => {
  const a = password()
  expect(a).toMatch(/^[A-Za-z0-9]{24}$/)
  expect(password()).not.toBe(a)
})
