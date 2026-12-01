// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { responseHeaders } from '../src/response-headers.ts'

test('responseHeaders strips hop-by-hop headers while keeping representation headers', () => {
  const input = new Headers({
    'content-type': 'application/javascript',
    'cache-control': 'no-cache',
    connection: 'keep-alive, x-custom-hop',
    'keep-alive': 'timeout=5',
    'x-custom-hop': 'drop-me',
    'service-worker-allowed': '/',
    'transfer-encoding': 'chunked',
  })
  const out = responseHeaders(input, { sharedOrigin: true })
  expect(out.get('content-type')).toBe('application/javascript')
  expect(out.get('cache-control')).toBe('no-cache')
  expect(out.get('connection')).toBeNull()
  expect(out.get('keep-alive')).toBeNull()
  expect(out.get('x-custom-hop')).toBeNull()
  expect(out.get('service-worker-allowed')).toBeNull()
  expect(out.get('transfer-encoding')).toBeNull()
})

test('Service-Worker-Allowed is dropped only on a shared-origin path alias', () => {
  const input = new Headers({
    'content-type': 'application/javascript',
    'service-worker-allowed': '/',
  })
  expect(responseHeaders(input).get('service-worker-allowed')).toBe('/')
  expect(
    responseHeaders(input, { sharedOrigin: false }).get(
      'service-worker-allowed',
    ),
  ).toBe('/')
  expect(
    responseHeaders(input, { sharedOrigin: true }).get(
      'service-worker-allowed',
    ),
  ).toBeNull()
})
