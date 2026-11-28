// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { build } from 'vite'

test('production build renders a module entry point', async () => {
  await build({ logLevel: 'error' })
  const page = await readFile('dist/index.html', 'utf8')
  assert.match(page, /<script type="module"[^>]*src="[^"]+\.js"/)
})
