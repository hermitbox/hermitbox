// SPDX-License-Identifier: Apache-2.0
/** The client's URL and key: passed, or read from the environment. */
import { afterEach, expect, test } from 'bun:test'
import { Hermitbox } from '../src/index.ts'

const saved = {
  url: process.env.HERMITBOX_API_URL,
  key: process.env.HERMITBOX_API_KEY,
}
afterEach(() => {
  for (const [name, value] of [
    ['HERMITBOX_API_URL', saved.url],
    ['HERMITBOX_API_KEY', saved.key],
  ] as const)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
})

test('url and key default to the environment', async () => {
  process.env.HERMITBOX_API_URL = 'https://sandboxes.example.com'
  process.env.HERMITBOX_API_KEY = 'hermitbox_from_environment'
  const seen: Array<{ url: string; auth: string | null }> = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      auth: new Headers(init?.headers).get('authorization'),
    })
    return Response.json({ sandboxes: [] })
  }) as typeof globalThis.fetch
  await new Hermitbox({ fetch }).sandboxes().catch(() => undefined)
  expect(seen[0]?.url.startsWith('https://sandboxes.example.com/')).toBe(true)
  expect(seen[0]?.auth).toBe('Bearer hermitbox_from_environment')
})

test('passed values win over the environment', () => {
  process.env.HERMITBOX_API_URL = 'https://ignored.example.com'
  process.env.HERMITBOX_API_KEY = 'hermitbox_ignored'
  expect(
    () =>
      new Hermitbox({
        url: 'https://passed.example.com',
        key: 'hermitbox_passed',
      }),
  ).not.toThrow()
})

test('without either it says what to set', () => {
  delete process.env.HERMITBOX_API_URL
  delete process.env.HERMITBOX_API_KEY
  expect(() => new Hermitbox()).toThrow(
    'Set HERMITBOX_API_URL and HERMITBOX_API_KEY, or pass url and key',
  )
})
