// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import {
  DEFAULT_LIMITS,
  MAX_AGE_S,
  MAX_KEEP_S,
  readLimits,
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
