// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { handler } from './build/handler.js'

test('the built Node handler renders the home page', async (t) => {
  const server = createServer(handler)
  t.after(() => server[Symbol.asyncDispose]())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`)
  assert.ok(response.ok)
  assert.match(await response.text(), /<h1[^>]*>Welcome to hermitbox<\/h1>/)
})
