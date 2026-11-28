// SPDX-License-Identifier: Apache-2.0
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { listen } from './app.mjs'

test('the preview reads the current project value', async () => {
  let value = 'first'
  const server = await listen(async () => value, 0, '127.0.0.1')
  try {
    const url = `http://127.0.0.1:${server.address().port}/`
    assert.deepEqual(await (await fetch(url)).json(), { message: 'first' })
    value = 'second'
    assert.deepEqual(await (await fetch(url)).json(), { message: 'second' })
    assert.equal((await fetch(new URL('unknown', url))).status, 404)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
