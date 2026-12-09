// SPDX-License-Identifier: Apache-2.0
/** The playground's limits, terminal frames, Turnstile check and origin and cookie rules. */

import { describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { readPageFrame, toAgent } from '../src/frames.ts'
import type { Fetch } from '../src/hermitbox.ts'
import {
  admit,
  DEFAULT_LIMITS,
  emptyLedger,
  MAX_LIFETIME_S,
  nextFreeMs,
  readLimits,
  record,
  release,
} from '../src/limits.ts'
import type { Env, Namespace } from '../src/runtime.ts'
import { verifyTurnstile } from '../src/turnstile.ts'
import worker, { sameOrigin, sessionId, unframed } from '../src/worker.ts'

const limits = { ...DEFAULT_LIMITS, concurrent: 2, perSession: 2 }

describe('limits', () => {
  test('a variable can lower the lifetime but never raise it past the ceiling', () => {
    expect(readLimits({ PLAY_LIFETIME_S: '60' }).lifetimeS).toBe(60)
    expect(readLimits({ PLAY_LIFETIME_S: '86400' }).lifetimeS).toBe(
      MAX_LIFETIME_S,
    )
    expect(readLimits({ PLAY_CONCURRENT: 'many' }).concurrent).toBe(
      DEFAULT_LIMITS.concurrent,
    )
  })

  test('the global cap refuses once every slot is leased', () => {
    let ledger = emptyLedger()
    for (const [box, session] of [
      ['a', 's1'],
      ['b', 's2'],
    ]) {
      const request = { session, address: session, fresh: true }
      expect(admit(ledger, limits, request, 0)).toBeUndefined()
      ledger = record(
        ledger,
        limits,
        { box, session, expiresAt: 100 },
        request,
        0,
      )
    }
    expect(
      admit(ledger, limits, { session: 's3', address: 'x', fresh: true }, 1),
    ).toBe('full')
    ledger = release(ledger, 'a')
    expect(
      admit(ledger, limits, { session: 's3', address: 'x', fresh: true }, 1),
    ).toBeUndefined()
  })

  test('a full playground says when its first lease ends by itself', () => {
    let ledger = emptyLedger()
    expect(nextFreeMs(ledger, limits, 0)).toBe(0)
    for (const [box, expiresAt] of [
      ['a', 900],
      ['b', 300],
    ] as const)
      ledger = record(
        ledger,
        limits,
        { box, session: box, expiresAt },
        { address: box, fresh: true },
        0,
      )
    expect(nextFreeMs(ledger, limits, 100)).toBe(200)
    // A lease past its expiry is not waited on.
    expect(nextFreeMs(ledger, limits, 400)).toBe(500)
    expect(readLimits({ PLAY_ABANDON_S: '30' }).abandonS).toBe(30)
  })

  test('a lease ends at its expiry without a release', () => {
    const ledger = record(
      emptyLedger(),
      { ...limits, concurrent: 1 },
      { box: 'a', session: 's1', expiresAt: 100 },
      { address: 'x', fresh: true },
      0,
    )
    const request = { session: 's2', address: 'y', fresh: true }
    expect(admit(ledger, { ...limits, concurrent: 1 }, request, 99)).toBe(
      'full',
    )
    expect(
      admit(ledger, { ...limits, concurrent: 1 }, request, 100),
    ).toBeUndefined()
  })

  test('a session holds at most its original and one fork', () => {
    const wide = { ...limits, concurrent: 10 }
    let ledger = emptyLedger()
    for (const box of ['a', 'b'])
      ledger = record(
        ledger,
        wide,
        { box, session: 's1', expiresAt: 100 },
        { address: 'x', fresh: false },
        0,
      )
    expect(
      admit(ledger, wide, { session: 's1', address: 'x', fresh: false }, 1),
    ).toBe('session_full')
  })

  test('one address may start only so many sessions in a window', () => {
    const wide = { ...limits, concurrent: 10, startsPerWindow: 2 }
    let ledger = emptyLedger()
    for (const session of ['s1', 's2'])
      ledger = release(
        record(
          ledger,
          wide,
          { box: session, session, expiresAt: 100 },
          { address: 'x', fresh: true },
          0,
        ),
        session,
      )
    const next = { session: 's3', address: 'x', fresh: true }
    expect(admit(ledger, wide, next, 1)).toBe('rate_limited')
    expect(admit(ledger, wide, { ...next, address: 'y' }, 1)).toBeUndefined()
    expect(admit(ledger, wide, { ...next, fresh: false }, 1)).toBeUndefined()
    expect(admit(ledger, wide, next, wide.windowMs)).toBeUndefined()
  })
})

describe('terminal frames', () => {
  test('keystrokes become base64 stdin and sizes are bounded', () => {
    const stdin = readPageFrame(JSON.stringify({ type: 'stdin', data: 'ls\r' }))
    expect(stdin?.type === 'stdin' && toAgent(stdin)).toEqual({
      type: 'stdin',
      bytes: 'bHMN',
    })
    expect(
      readPageFrame(JSON.stringify({ type: 'resize', cols: 9999, rows: 0 })),
    ).toEqual({ type: 'resize', cols: 400, rows: 1 })
  })

  test('open is read on its own, with nothing for the shell', () => {
    expect(
      readPageFrame(JSON.stringify({ type: 'open', data: 'rm -rf /\r' })),
    ).toEqual({ type: 'open' })
  })

  test('prompt is read on its own, with nothing for the shell', () => {
    expect(
      readPageFrame(JSON.stringify({ type: 'prompt', data: 'reboot\r' })),
    ).toEqual({ type: 'prompt' })
  })

  test('anything but a keystroke, a size, open or prompt is dropped', () => {
    expect(
      readPageFrame(JSON.stringify({ type: 'signal', signal: 'KILL' })),
    ).toBeUndefined()
    expect(readPageFrame('not json')).toBeUndefined()
    expect(readPageFrame(new ArrayBuffer(4))).toBeUndefined()
  })
})

describe('turnstile', () => {
  test('a missing token or secret never reaches siteverify', async () => {
    let calls = 0
    const send = (async () => {
      calls++
      return Response.json({ success: true })
    }) as Fetch
    expect(await verifyTurnstile('', 'token', '', send)).toBe(false)
    expect(await verifyTurnstile('secret', undefined, '', send)).toBe(false)
    expect(calls).toBe(0)
    expect(await verifyTurnstile('secret', 'token', '1.2.3.4', send)).toBe(true)
  })

  test('a failed verification refuses', async () => {
    const send = (async () => Response.json({ success: false })) as Fetch
    expect(await verifyTurnstile('secret', 'token', '', send)).toBe(false)
  })
})

describe('worker', () => {
  const sessions = {
    idFromString(id: string) {
      if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError('Invalid id')
      return { toString: () => id }
    },
    newUniqueId: () => ({ toString: () => 'f'.repeat(64) }),
  } as unknown as Namespace

  test('a host-only cookie names its session; a bad one or two start another', () => {
    const named = 'a'.repeat(64)
    const asked = (cookie: string) =>
      sessionId(
        new Request('https://play.example/api/state', { headers: { cookie } }),
        sessions,
      )
    const cookie = `__Host-play_session=${named}`
    expect(asked(`x=1; ${cookie}`).fresh).toBe(false)
    expect(asked(cookie).id.toString()).toBe(named)
    // A cookie a sibling site could set, with a Domain, has no `__Host-` name.
    expect(asked(`play_session=${named}`).fresh).toBe(true)
    expect(
      asked(`${cookie}; __Host-play_session=${'b'.repeat(64)}`).fresh,
    ).toBe(true)
    expect(asked('__Host-play_session=../../etc').fresh).toBe(true)
    expect(asked('').fresh).toBe(true)
  })

  test('a call that names no origin, or another, is refused', () => {
    const from = (verb: string, origin?: string) =>
      sameOrigin(
        new Request(`https://play.example/api/${verb}`, {
          method: 'POST',
          headers: origin ? { origin } : {},
        }),
        verb,
      )
    expect(from('delete', 'https://play.example')).toBe(true)
    expect(from('delete', 'https://elsewhere.example')).toBe(false)
    expect(from('delete', 'https://sibling.play.example')).toBe(false)
    expect(from('delete')).toBe(false)
    expect(from('run')).toBe(false)
    expect(from('terminal')).toBe(false)
    expect(from('state')).toBe(true)
  })

  test('a verb sent as a GET changes nothing', async () => {
    const env = {
      SESSIONS: sessions,
      CAPACITY: sessions,
      ASSETS: { fetch: async () => new Response('page') },
    } as unknown as Env
    const response = await worker.fetch(
      new Request('https://play.example/api/delete', {
        headers: { origin: 'https://play.example' },
      }),
      env,
    )
    expect(response.status).toBe(StatusCodes.METHOD_NOT_ALLOWED)
    // No other page may frame an answer, so none can lay a decoy over the buttons.
    expect(response.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'none'",
    )
    expect(response.headers.get('x-frame-options')).toBe('DENY')
  })

  test("only the Run button's frame may be framed by another page", async () => {
    const answered = (path: string) =>
      unframed(new Response('page'), path).headers.get(
        'content-security-policy',
      )
    expect(answered('/')).toBe("frame-ancestors 'none'")
    expect(answered('/embed')).toBeNull()
    expect(answered('/embed.html')).toBeNull()
    const headers = await Bun.file(
      new URL('../public/_headers', import.meta.url),
    ).text()
    expect(headers).toContain("Content-Security-Policy: frame-ancestors 'none'")
    expect(headers).toContain('X-Frame-Options: DENY')
    for (const path of ['/embed', '/embed.html'])
      expect(headers).toContain(
        `${path}\n  ! Content-Security-Policy\n  ! X-Frame-Options`,
      )
  })
})
