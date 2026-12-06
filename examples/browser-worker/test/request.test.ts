// SPDX-License-Identifier: Apache-2.0
/** A request body that isn't an object with a public url is refused, never thrown on. */
import { expect, test } from 'bun:test'
import { asked } from '../src/request.ts'

test('a body that is not a JSON object is a malformed request', () => {
  for (const body of [null, 42, 'https://example.com/', [], true])
    expect(asked(body)).toEqual({
      refused: 'The body must be a JSON object: {"url", "screenshot"?}',
      invalid: true,
    })
})

test('screenshot must be a boolean', () => {
  expect(asked({ url: 'https://example.com/', screenshot: 'yes' })).toEqual({
    refused: 'screenshot must be true or false',
    invalid: true,
  })
})

test('a private address is refused, a public one asked for', () => {
  expect(asked({ url: 'http://127.0.0.1/' })).toEqual({
    refused: '127.0.0.1 is not a public address',
    invalid: false,
  })
  const wanted = asked({ url: 'https://example.com/', screenshot: true })
  expect('url' in wanted && wanted.url.href).toBe('https://example.com/')
  expect('url' in wanted && wanted.screenshot).toBe(true)
})
