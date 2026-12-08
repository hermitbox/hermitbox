// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** What a running edge says of its routes, as the control plane answers its polls or doesn't. Not for route application (`routes.ts`). */

import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import {
  ROUTES_VERSION_HEADER,
  ROUTES_WAIT_HEADER,
} from '../../control/src/edge-headers.ts'
import { RoutesPoll } from '../src/poll.ts'

const list = () =>
  new Response(JSON.stringify({ routes: [] }), {
    headers: { etag: '"a"', [ROUTES_VERSION_HEADER]: '1' },
  })

test('holds routes once a list is applied, and keeps doing so while the control plane is unreachable', async () => {
  let answer: () => Promise<Response> = async () => list()
  const poll = new RoutesPoll(
    () => answer(),
    async () => true,
  )
  expect(poll.heldOnce()).toBe(false)
  expect(poll.current()).toBe(false)

  await poll.sync()
  expect(poll.heldOnce()).toBe(true)
  expect(poll.current()).toBe(true)

  answer = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  await expect(poll.sync()).rejects.toThrow('ECONNREFUSED')
  answer = async () =>
    new Response(null, { status: StatusCodes.SERVICE_UNAVAILABLE })
  await expect(poll.sync()).rejects.toThrow(
    String(StatusCodes.SERVICE_UNAVAILABLE),
  )
  expect(poll.heldOnce()).toBe(true)
})

test('is not held while the first list is not applied', async () => {
  const poll = new RoutesPoll(
    async () => list(),
    async () => false,
  )
  await poll.sync()
  expect(poll.heldOnce()).toBe(false)
})

test('asks to be held only when told to, and asks again at once only after a held answer', async () => {
  const asked: Record<string, string>[] = []
  let answer: () => Response = () => list()
  const poll = new RoutesPoll(
    async (headers) => {
      asked.push(headers)
      return answer()
    },
    async () => true,
  )
  await poll.sync()
  expect(asked[0]?.[ROUTES_WAIT_HEADER]).toBeUndefined()
  expect(poll.waited).toBe(false)

  // A control plane that keeps no wait says none back: asks stay a second apart.
  await poll.sync(SECOND_MS)
  expect(asked[1]?.[ROUTES_WAIT_HEADER]).toBe(String(SECOND_MS))
  expect(poll.waited).toBe(false)

  answer = () =>
    new Response(null, {
      status: StatusCodes.NOT_MODIFIED,
      headers: { [ROUTES_WAIT_HEADER]: String(SECOND_MS) },
    })
  expect(await poll.sync(SECOND_MS)).toBe(false)
  expect(poll.waited).toBe(true)

  answer = () =>
    new Response(null, {
      status: StatusCodes.SERVICE_UNAVAILABLE,
      headers: { [ROUTES_WAIT_HEADER]: String(SECOND_MS) },
    })
  await expect(poll.sync(SECOND_MS)).rejects.toThrow(
    String(StatusCodes.SERVICE_UNAVAILABLE),
  )
  expect(poll.waited).toBe(false)
})

test('does not ask again at once for a list it could not hold', async () => {
  const poll = new RoutesPoll(
    async () =>
      new Response(JSON.stringify({ routes: [] }), {
        headers: {
          etag: '"a"',
          [ROUTES_VERSION_HEADER]: '1',
          [ROUTES_WAIT_HEADER]: String(SECOND_MS),
        },
      }),
    async () => false,
  )
  expect(await poll.sync(SECOND_MS)).toBe(false)
  expect(poll.waited).toBe(false)
})
