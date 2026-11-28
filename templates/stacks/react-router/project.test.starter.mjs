// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequestHandler } from 'react-router'
import * as build from './build/server/index.js'

test('the production request handler renders the home route', async () => {
  const handle = createRequestHandler(build, 'production')
  const response = await handle(new Request('http://localhost/'))
  assert.ok(response.ok)
  assert.match(await response.text(), /<h1[^>]*>Welcome to hermitbox<\/h1>/)
})
