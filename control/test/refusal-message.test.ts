// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** What a refused public request says: a node's refusal in the node's own words. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { NodeRefused } from '../src/node-client.ts'
import { refusalMessage } from '../src/public-api.ts'

test("a node's refusal keeps the node's message", () => {
  const refused = new NodeRefused(
    StatusCodes.NOT_FOUND,
    'not_found',
    'No such image: ghcr.io/hermitbox/hermitbox-browser:0.0.0',
    undefined,
  )
  expect(refusalMessage(refused, refused.code)).toBe(
    'No such image: ghcr.io/hermitbox/hermitbox-browser:0.0.0',
  )
})

test('a failure with no words of its own says no node could complete it', () => {
  expect(refusalMessage(new Error('socket hang up'), 'no_room')).toBe(
    'No node can complete this request',
  )
})
