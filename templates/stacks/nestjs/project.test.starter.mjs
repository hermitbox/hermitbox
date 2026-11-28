// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { constants } from 'node:http2'
import { test } from 'node:test'
import { listen } from './dist/main.js'

test('the compiled NestJS application serves the controller and reports missing routes', async (t) => {
  const app = await listen(0)
  t.after(() => app.close())
  const url = await app.getUrl()
  const response = await fetch(url)
  assert.equal(response.status, constants.HTTP_STATUS_OK)
  assert.deepEqual(await response.json(), { message: 'Welcome to hermitbox' })
  const missing = await fetch(`${url}/missing`)
  assert.equal(missing.status, constants.HTTP_STATUS_NOT_FOUND)
  await missing.body.cancel()
})
