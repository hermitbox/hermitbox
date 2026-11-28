// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { constants } from 'node:http2'
import { test } from 'node:test'
import { listen } from './app.mjs'

test('the root route returns JSON and unknown routes are missing', async (t) => {
  const server = await listen(0, '127.0.0.1')
  t.after(() => server[Symbol.asyncDispose]())
  if (!server.listening) await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const response = await fetch(url)
  assert.equal(response.status, constants.HTTP_STATUS_OK)
  assert.match(response.headers.get('content-type'), /application\/json/)
  assert.deepEqual(await response.json(), { message: 'Welcome to hermitbox' })
  const missing = await fetch(`${url}/missing`)
  assert.equal(missing.status, constants.HTTP_STATUS_NOT_FOUND)
  await missing.body.cancel()
})
