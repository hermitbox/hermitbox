// SPDX-License-Identifier: Apache-2.0
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { BRIDGE_BUNDLE, buildBridge } from '../scripts/bridge-bundle.ts'

test('the committed bridge bundle is what bridge-main.ts builds to', async () => {
  // If this fails: bun integrations/postgres/scripts/bridge-bundle.ts
  expect(readFileSync(BRIDGE_BUNDLE, 'utf8')).toBe(await buildBridge())
})
