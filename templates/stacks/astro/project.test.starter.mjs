// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

test('the production site contains the rendered home page', async () => {
  const html = await readFile('dist/index.html', 'utf8')
  assert.match(html, /<h1[^>]*>Welcome to hermitbox<\/h1>/)
})
