// SPDX-License-Identifier: Apache-2.0
/** The demo's limits, the terminal's frames, and the Worker's origin and cookie rules. */

import { describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { HANG_UP, readPageFrame, toAgent } from '../src/frames.ts'
import {
  admit,
  DEFAULT_LIMITS,
  emptyLedger,
  LEASE_MS,
  MAX_KEEP_S,
  noteWake,
  readLimits,
  record,
  release,
  renew,
  retryAfterS,
  typicalWake,
  WAKES_KEPT,
} from '../src/limits.ts'
import type { Env, Namespace } from '../src/runtime.ts'
import worker, { sameOrigin, sessionId } from '../src/worker.ts'

const limits = { ...DEFAULT_LIMITS, running: 2, startsPerHour: 2 }

function lease(box: string, session = 's', fresh = false) {
  return { box, session, address: '203.0.113.7', fresh }
}

describe('limits', () => {
  test('a variable can shorten the keep time but never lengthen it past a day', () => {
    expect(readLimits({ LINUX_KEEP_S: '60' }).keepS).toBe(60)
    expect(readLimits({ LINUX_KEEP_S: '999999' }).keepS).toBe(MAX_KEEP_S)
    expect(readLimits({ LINUX_RUNNING: 'many' }).running).toBe(
      DEFAULT_LIMITS.running,
    )
  })

  test('the cap counts awake machines, and a sleeping one gives its room back', () => {
    let ledger = emptyLedger()
    ledger = record(ledger, lease('a'), 0)
    ledger = record(ledger, lease('b'), 0)
    expect(admit(ledger, limits, lease('c'), 0)).toBe('full')
    // A machine already leased wakes again, and a lease can take another one's place.
    expect(admit(ledger, limits, lease('a'), 0)).toBeUndefined()
    expect(
      admit(ledger, limits, { ...lease('c'), replaces: 'a' }, 0),
    ).toBeUndefined()
    ledger = release(ledger, ['b'])
    expect(admit(ledger, limits, lease('c'), 0)).toBeUndefined()
  })

  test('a lease nobody renews ends by itself, and says when', () => {
    let ledger = record(emptyLedger(), lease('a'), 0)
    ledger = record(ledger, lease('b'), LEASE_MS / 2)
    expect(retryAfterS(ledger, 0)).toBe(LEASE_MS / 1000)
    ledger = renew(ledger, ['a'], LEASE_MS / 2)
    expect(admit(ledger, limits, lease('c'), LEASE_MS)).toBe('full')
    expect(
      admit(ledger, limits, lease('c'), LEASE_MS + LEASE_MS / 2),
    ).toBeUndefined()
  })

  test('one address starts only so many first machines in an hour', () => {
    let ledger = emptyLedger()
    for (const box of ['a', 'b']) {
      expect(admit(ledger, limits, lease(box, box, true), 0)).toBeUndefined()
      ledger = release(record(ledger, lease(box, box, true), 0), [box])
    }
    expect(admit(ledger, limits, lease('c', 'c', true), 0)).toBe('rate_limited')
    // Waking a machine it already has is not a start.
    expect(admit(ledger, limits, lease('a'), 0)).toBeUndefined()
  })

  test('the wake time shown is the median of the latest wakes', () => {
    let ledger = emptyLedger()
    expect(typicalWake(ledger)).toBeUndefined()
    for (const ms of [900, 3000, 1200]) ledger = noteWake(ledger, ms)
    expect(typicalWake(ledger)).toBe(1200)
    ledger = noteWake(ledger, 1000)
    expect(typicalWake(ledger)).toBe(1100)
    for (let n = 0; n < WAKES_KEPT; n += 1) ledger = noteWake(ledger, 500)
    expect(ledger.wakes).toHaveLength(WAKES_KEPT)
    expect(typicalWake(ledger)).toBe(500)
  })
})

describe('terminal frames', () => {
  test('keystrokes become base64 stdin and sizes are bounded', () => {
    expect(toAgent({ type: 'stdin', data: 'ls\r' })).toEqual({
      type: 'stdin',
      bytes: btoa('ls\r'),
    })
    expect(readPageFrame('{"type":"resize","cols":9999,"rows":0}')).toEqual({
      type: 'resize',
      cols: 400,
      rows: 1,
    })
  })

  test('anything but a keystroke, a size or open is dropped', () => {
    expect(readPageFrame('{"type":"open"}')).toEqual({ type: 'open' })
    expect(readPageFrame('{"type":"signal","signal":"KILL"}')).toBeUndefined()
    expect(readPageFrame('not json')).toBeUndefined()
  })

  test('the Worker hangs up a shell with a signal the agent reads', () => {
    expect(HANG_UP).toEqual({ type: 'signal', signal: 'HUP' })
  })
})

describe('the Worker', () => {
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
        new Request('https://linux.example/api/state', { headers: { cookie } }),
        sessions,
      )
    const cookie = `__Host-linux_session=${named}`
    expect(asked(cookie).fresh).toBe(false)
    expect(asked(cookie).id.toString()).toBe(named)
    // A cookie a sibling site could set, with a Domain, has no `__Host-` name.
    expect(asked(`linux_session=${named}`).fresh).toBe(true)
    expect(
      asked(`${cookie}; __Host-linux_session=${'b'.repeat(64)}`).fresh,
    ).toBe(true)
    expect(asked('__Host-linux_session=nope').fresh).toBe(true)
    expect(asked('').fresh).toBe(true)
  })

  test('a call that names no origin, or another, is refused', () => {
    const from = (verb: string, origin?: string) =>
      sameOrigin(
        new Request(`https://linux.example/api/${verb}`, {
          method: 'POST',
          headers: origin ? { origin } : {},
        }),
        verb,
      )
    expect(from('reset', 'https://linux.example')).toBe(true)
    expect(from('reset', 'https://elsewhere.example')).toBe(false)
    expect(from('reset')).toBe(false)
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
      new Request('https://linux.example/api/reset', {
        headers: { origin: 'https://linux.example' },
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

  test("the page's own files forbid framing too", async () => {
    const headers = await Bun.file(
      new URL('../public/_headers', import.meta.url),
    ).text()
    expect(headers).toContain("Content-Security-Policy: frame-ancestors 'none'")
    expect(headers).toContain('X-Frame-Options: DENY')
  })
})
