// SPDX-License-Identifier: Apache-2.0
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')

test('the App Router has a root layout and page', () => {
  for (const path of ['app/layout.jsx', 'app/page.jsx']) assert.ok(existsSync(path), path)
})
