// SPDX-License-Identifier: AGPL-3.0-only
/** Tests of the push demo's limits: the variables, their ceilings, and the
 * places a start holds. */
import { expect, test } from 'bun:test'
import {
  DEFAULT_LIMITS,
  deletedAfter,
  type Hold,
  MAX_AGE_S,
  MAX_KEEP_S,
  readLimits,
  STARTING_MS,
  taken,
  VARS,
} from '../src/limits.ts'

test('without variables the defaults hold', () => {
  expect(readLimits({})).toEqual(DEFAULT_LIMITS)
})

test('a variable that is not a positive whole number is ignored', () => {
  const limits = readLimits({
    [VARS.live]: '0',
    [VARS.units]: 'two',
    [VARS.versions]: '1.5',
  })
  expect(limits.live).toBe(DEFAULT_LIMITS.live)
  expect(limits.units).toBe(DEFAULT_LIMITS.units)
  expect(limits.versions).toBe(DEFAULT_LIMITS.versions)
})

test('a variable sets its limit', () => {
  expect(readLimits({ [VARS.live]: '30' }).live).toBe(30)
})

test('no variable raises the lifetimes past their ceilings', () => {
  const limits = readLimits({
    [VARS.keepS]: String(MAX_KEEP_S * 7),
    [VARS.maxAgeS]: String(MAX_AGE_S * 7),
  })
  expect(limits.keepS).toBe(MAX_KEEP_S)
  expect(limits.maxAgeS).toBe(MAX_AGE_S)
  expect(readLimits({ [VARS.keepS]: '60' }).keepS).toBe(60)
})

test('the end is told from the first push when the maximum age comes first', () => {
  expect(deletedAfter(DEFAULT_LIMITS, 'your last visit')).toBe(
    '24 h after your last visit',
  )
  const hour = readLimits({ PUSH_KEEP_S: '3600', PUSH_MAX_AGE_S: '3600' })
  expect(deletedAfter(hour, 'your last visit')).toBe('1 h after the first push')
})

test('a place stays taken from its start until Hermitbox lists it', () => {
  const holds = new Map<string, Hold>([
    ['a', { at: 1000 }],
    ['b', { at: 1000, sandbox: 'sb_b' }],
    ['old', { at: 1000 - STARTING_MS - 1 }],
  ])
  // Still starting (a), started but not listed yet (b): both count.
  expect(taken(holds, ['sb_x'], 1000)).toBe(3)
  // Listed once: not counted twice.
  expect(taken(holds, ['sb_x', 'sb_b'], 1000)).toBe(3)
  // A hold past its time is dropped.
  expect(holds.has('old')).toBe(false)
})

test('a copy listed before its id reaches the gate is counted once', () => {
  // Six places given at once; four copies are listed starting, carrying
  // their places' tokens, before any id came back to the gate.
  const holds = new Map<string, Hold>(
    ['a', 'b', 'c', 'd', 'e', 'f'].map((token) => [token, { at: 1000 }]),
  )
  const listed = ['sb_a', 'sb_b', 'sb_c', 'sb_d']
  expect(taken(holds, listed, 1000)).toBe(10)
  expect(taken(holds, listed, 1000, undefined, ['a', 'b', 'c', 'd'])).toBe(6)
  expect([...holds.keys()]).toEqual(['e', 'f'])
})

test('a sandbox being replaced gives its place, held or listed', () => {
  const holds = new Map<string, Hold>([['a', { at: 1000, sandbox: 'sb_old' }]])
  expect(taken(holds, [], 1000)).toBe(1)
  expect(taken(holds, [], 1000, 'sb_old')).toBe(0)
  expect(taken(new Map(), ['sb_old', 'sb_x'], 1000, 'sb_old')).toBe(1)
})

test('a hold ends once its sandbox is listed, so a stop frees it', () => {
  const holds = new Map<string, Hold>([['a', { at: 1000, sandbox: 'sb_a' }]])
  expect(taken(holds, ['sb_a'], 1000)).toBe(1)
  // Stopped after it was listed: no longer listed, and its hold is gone.
  expect(taken(holds, [], 1001)).toBe(0)
})
