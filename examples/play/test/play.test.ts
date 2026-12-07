// SPDX-License-Identifier: Apache-2.0
/** The playground's limits, terminal frames, Turnstile check and origin and cookie rules. */

import { describe, expect, test } from 'bun:test'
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
import type { Namespace } from '../src/runtime.ts'
import { verifyTurnstile } from '../src/turnstile.ts'
import { sameOrigin, sessionId } from '../src/worker.ts'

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

  test('a cookie names its session; a bad one starts another', () => {
    const named = new Request('https://play.example/api/state', {
      headers: { cookie: `x=1; play_session=${'a'.repeat(64)}` },
    })
    expect(sessionId(named, sessions)).toMatchObject({ fresh: false })
    const bad = new Request('https://play.example/api/state', {
      headers: { cookie: 'play_session=../../etc' },
    })
    expect(sessionId(bad, sessions)).toMatchObject({ fresh: true })
  })

  test('a call from another origin is refused', () => {
    const from = (origin: string) =>
      new Request('https://play.example/api/start', {
        method: 'POST',
        headers: { origin },
      })
    expect(sameOrigin(from('https://play.example'))).toBe(true)
    expect(sameOrigin(from('https://elsewhere.example'))).toBe(false)
  })
})
