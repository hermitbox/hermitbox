// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

test('the exported web site references a built Metro entry containing the application', async () => {
  const html = await readFile('dist/index.html', 'utf8')
  const entry = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1]
  assert.ok(entry)
  const base = (process.env.HERMITBOX_PREVIEW_PATH || '') + '/'
  const path = new URL(entry, 'http://localhost').pathname
  assert.ok(path.startsWith(base))
  const bundle = await readFile(`dist/${path.slice(base.length)}`, 'utf8')
  assert.match(bundle, /Welcome to hermitbox/)
})
