// SPDX-License-Identifier: AGPL-3.0-only
/** The guards against another page on the same site: another preview's
 * page, which shares this host's cookie, can't press the bar's buttons or ask
 * for a copy, and no other host's page may frame one the bar is on or the
 * demo's own pages. */
import { expect, mock, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'

// One `bun test` run shares this mock with every test file after it, so it
// carries each export they import (integrations/cloudflare's WorkerEntrypoint).
class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { visitCopy, withBar } = await import('../src/copies.ts')
const { default: worker } = await import('../src/worker.ts')
const { CHECK_PATH, COPY_PATH, MOMENT_PATH, START_OVER_PATH } = await import(
  '../src/visitor.ts'
)

const HOST = 'https://notes.push.example'

function visit(path: string, headers: Record<string, string>) {
  return {
    request: new Request(`${HOST}${path}`, { method: 'POST', headers }),
    env: {
      TURNSTILE_SECRET: 'secret',
      TURNSTILE_SITE_KEY: 'key',
      HERMITBOX_API_URL: 'https://hermitbox.example',
      HERMITBOX_API_KEY: 'key',
      REMOTE: { idFromName: () => 'notes', get: () => ({}) },
    },
    ctx: { waitUntil: () => undefined },
    limits: {},
    name: 'notes',
    wanted: 0,
    allowed: 'push.example',
    newest: HOST,
    address: '192.0.2.1',
    checked: false,
  } as never
}

const shared = async () => new Response('shared')

test("another preview's page can't press the bar's buttons or ask for a copy", async () => {
  for (const path of [START_OVER_PATH, MOMENT_PATH, COPY_PATH])
    for (const headers of <Record<string, string>[]>[
      { 'sec-fetch-site': 'same-site', origin: 'https://evil.push.example' },
      { 'sec-fetch-site': 'cross-site' },
      { origin: 'https://evil.push.example' },
      {},
    ]) {
      const answer = await visitCopy(visit(path, headers), shared)
      expect(answer.status).toBe(StatusCodes.FORBIDDEN)
    }
})

test("the preview's own page presses them, even when it sends no referrer", async () => {
  for (const headers of <Record<string, string>[]>[
    { 'sec-fetch-site': 'same-origin', origin: HOST },
    // An app's `Referrer-Policy: no-referrer` turns a form's Origin into null.
    { 'sec-fetch-site': 'same-origin', origin: 'null' },
    { origin: HOST },
  ]) {
    // With no visitor, start over has nothing to let go of and opens `/`.
    const answer = await visitCopy(visit(START_OVER_PATH, headers), shared)
    expect(answer.status).toBe(StatusCodes.SEE_OTHER)
  }
  // Our own checks carry the check key, which no page has.
  const checked = { ...(visit(START_OVER_PATH, {}) as object), checked: true }
  expect((await visitCopy(checked as never, shared)).status).toBe(
    StatusCodes.SEE_OTHER,
  )
})

test('the check page and the pages the bar is on are framed by their own host alone', async () => {
  const check = await visitCopy(
    {
      ...(visit(CHECK_PATH, {}) as object),
      request: new Request(`${HOST}${CHECK_PATH}`),
    } as never,
    shared,
  )
  expect(check.status).toBe(StatusCodes.OK)
  expect(check.headers.get('content-security-policy')).toBe(
    "frame-ancestors 'self'",
  )
  expect(check.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  const bar = {
    kind: 'own',
    others: 0,
    ends: '24 h after your last visit',
    moment: false,
  } as const
  const page = withBar(
    new Response('<p>notes</p>', {
      headers: {
        'content-type': 'text/html',
        'content-security-policy': "default-src 'self'",
      },
    }),
    bar,
  )
  // The app's own policy holds beside it.
  expect(page.headers.get('content-security-policy')).toBe(
    "default-src 'self', frame-ancestors 'self'",
  )
  const data = withBar(
    new Response('{}', { headers: { 'content-type': 'application/json' } }),
    bar,
  )
  expect(data.headers.get('content-security-policy')).toBeNull()
})

test("no other page may frame the demo's own host", async () => {
  const answer = await worker.fetch(
    new Request('https://push.example/api/name') as never,
    { PUSH_HOST: 'push.example' } as never,
    {} as never,
  )
  expect(answer.status).toBe(StatusCodes.OK)
  expect(answer.headers.get('content-security-policy')).toBe(
    "frame-ancestors 'none'",
  )
  expect(answer.headers.get('x-frame-options')).toBe('DENY')
})
