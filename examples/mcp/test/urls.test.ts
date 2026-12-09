// SPDX-License-Identifier: AGPL-3.0-only
/** `urls.ts`: a URL's secret, and the paths that carry it. */
import { expect, test } from 'bun:test'
import { newSecret, route } from '../src/urls.ts'

test('a secret is 32 random bytes the paths read back', () => {
  const secret = newSecret()
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(newSecret()).not.toBe(secret)
  expect(route(`/u/${secret}/mcp`)).toEqual({ secret, kind: 'mcp' })
  expect(route(`/api/u/${secret}`)).toEqual({ secret, kind: 'view' })
  expect(route(`/api/u/${secret}/live`)).toEqual({ secret, kind: 'live' })
})

test('anything else is not a URL', () => {
  const secret = newSecret()
  expect(route(`/u/${secret}`)).toBeNull()
  expect(route(`/api/u/${secret}/mcp`)).toBeNull()
  expect(route('/u/short/mcp')).toBeNull()
})
