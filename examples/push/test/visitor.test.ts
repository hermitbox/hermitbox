// SPDX-License-Identifier: AGPL-3.0-only
/** The pure parts of a visitor's own copy: the cookie, which requests make
 * a copy, the choice between pool, fork and shared preview, the idle stop
 * and the bar. */
import { expect, test } from 'bun:test'
import { MINUTE_MS, MINUTE_S } from '../../../control/src/durations.ts'
import {
  barHtml,
  barText,
  type Copy,
  checkPage,
  choose,
  isNavigation,
  momentCookie,
  momentPage,
  newVisitor,
  quiet,
  readMoment,
  readVisitor,
  serves,
  visitorCookie,
} from '../src/visitor.ts'

const copy = (over: Partial<Copy> = {}): Copy => ({
  sandbox: 'sb_1',
  origin: 'https://a.example',
  n: 2,
  commit: 'c0ffee',
  run: { port: 3000, environment: {} },
  at: 0,
  running: true,
  extendedAt: 0,
  ...over,
})

const secret = 'test-cookie-secret'

test('a visitor is read back from the cookie it was given', async () => {
  const visitor = newVisitor()
  const cookie = (await visitorCookie(visitor, 60, 'x.example', secret)).split(
    ';',
  )[0]
  const request = new Request('https://x.example/', {
    headers: { cookie: `other=1; __Host-hermitbox-copy=bad; ${cookie}` },
  })
  expect(await readVisitor(request, secret)).toBe(visitor)

  const wrongHost = new Request('https://y.example/', {
    headers: { cookie },
  })
  expect(await readVisitor(wrongHost, secret)).toBeUndefined()
})

test('a cookie that is not one of ours names no visitor', async () => {
  for (const cookie of [
    'hermitbox-copy=../../etc',
    '__Host-hermitbox-copy=../../etc',
    '__Host-hermitbox-copy=0123456789abcdef0123456789abcdef',
  ]) {
    const request = new Request('https://x.example/', {
      headers: { cookie },
    })
    expect(await readVisitor(request, secret)).toBeUndefined()
  }
})

test('the cookie stays on its host and out of scripts', async () => {
  const cookie = await visitorCookie(newVisitor(), 86400, 'x.example', secret)
  expect(cookie.startsWith('__Host-hermitbox-copy=')).toBe(true)
  expect(cookie).toContain('Path=/;')
  expect(cookie).toContain('HttpOnly')
  expect(cookie).toContain('Secure')
  expect(cookie).toContain('SameSite=Lax')
  expect(cookie).not.toContain('Domain=')
})

test('only a page opened in a browser makes a copy', () => {
  const page = new Request('https://x.example/', {
    headers: { 'sec-fetch-mode': 'navigate' },
  })
  const image = new Request('https://x.example/a.png', {
    headers: { 'sec-fetch-mode': 'no-cors', accept: 'text/html' },
  })
  const curl = new Request('https://x.example/', {
    headers: { accept: 'text/html' },
  })
  const post = new Request('https://x.example/', {
    method: 'POST',
    headers: { 'sec-fetch-mode': 'navigate' },
  })
  expect(isNavigation(page)).toBe(true)
  expect(isNavigation(image)).toBe(false)
  expect(isNavigation(curl)).toBe(true)
  expect(isNavigation(post)).toBe(false)
})

test('the newest link keeps any copy; a version link wants its own', () => {
  expect(serves(copy({ n: 2 }), 0)).toBe(true)
  expect(serves(copy({ n: 2 }), 2)).toBe(true)
  expect(serves(copy({ n: 2 }), 3)).toBe(false)
  expect(serves(copy({ n: 2, moment: 'm' }), 2)).toBe(false)
  expect(serves(undefined, 0)).toBe(false)
})

test('a visitor gets a pooled copy, a fork, or the shared preview', () => {
  const base = { pool: [], n: 3, copyable: true }
  const pooled = { sandbox: 'sb_p', origin: 'https://p.example', n: 3 }
  expect(choose({ ...base, place: 'ok' }).kind).toBe('fork')
  expect(
    choose({ ...base, place: 'ok', pool: [{ ...pooled, n: 2 }, pooled] }),
  ).toEqual({ kind: 'pool', pooled })
  expect(choose({ ...base, place: 'full' })).toEqual({
    kind: 'shared',
    reason: 'full',
  })
  expect(choose({ ...base, place: 'address' })).toEqual({
    kind: 'shared',
    reason: 'address',
  })
  expect(choose({ ...base, place: 'ok', copyable: false })).toEqual({
    kind: 'shared',
    reason: 'none',
  })
})

test('copies quiet for the idle time stop; the alarm waits for the next', () => {
  const now = 10 * MINUTE_MS
  const { stop, next } = quiet(
    {
      old: copy({ at: now - 6 * MINUTE_MS }),
      fresh: copy({ at: now - MINUTE_MS }),
      stopped: copy({ at: 0, running: false }),
    },
    5 * MINUTE_S,
    now,
  )
  expect(stop).toEqual(['old'])
  expect(next).toBe(now + 4 * MINUTE_MS)
})

test('the bar says whose copy it is and why a preview is shared', () => {
  expect(
    barText({
      kind: 'own',
      others: 41,
      ends: '24 h after your last visit',
      moment: false,
    }),
  ).toContain('41 other people have their own')
  expect(barText({ kind: 'shared', reason: 'full', cap: 8 })).toContain(
    'All 8 private copies are in use',
  )
  const html = barHtml({
    kind: 'own',
    others: 0,
    ends: '24 h after your last visit',
    moment: true,
  })
  expect(html).toContain('action="/.hermitbox/moment"')
  expect(html).toContain('action="/.hermitbox/start-over"')
  expect(barHtml({ kind: 'shared', reason: 'none', cap: 2 })).not.toContain(
    '<form',
  )
})

test('a moment page escapes its link', () => {
  expect(momentPage('https://x.example/"><script>')).not.toContain('<script>')
})

test('a pending bar frames the check page, which asks for the copy', () => {
  const html = barHtml({ kind: 'pending', siteKey: '0x4AAA', moment: 'ab12' })
  expect(html).toContain('<iframe src="/.hermitbox/check?moment=ab12"')
  expect(html).toContain('href="/.hermitbox/check?moment=ab12"')
  expect(html).not.toContain('<script')
  const page = checkPage('0x4AAA', '</script><script>alert(1)')
  expect(page).toContain('challenges.cloudflare.com/turnstile/v0/api.js')
  expect(page).toContain('"path":"/.hermitbox/copy"')
  expect(page).toContain("appearance: 'interaction-only'")
  // A moment id can't close the script it is written into.
  expect(page).not.toContain('</script><script>alert')
  expect(barText({ kind: 'pending', siteKey: 'k' })).toContain(
    'while your own copy is made',
  )
})

test('a moment cookie is read back only on its signed host', async () => {
  const secret = 'test-cookie-secret'
  const setHeader = await momentCookie(
    '0123456789abcdef',
    600,
    'x.example',
    secret,
  )
  expect(setHeader.startsWith('__Host-hermitbox-moment=')).toBe(true)
  expect(setHeader).toContain('Path=/;')
  expect(setHeader).toContain('HttpOnly')
  expect(setHeader).toContain('Secure')
  expect(setHeader).toContain('SameSite=Lax')
  expect(setHeader).not.toContain('Domain=')
  const cookie = setHeader.split(';')[0]
  const request = (value: string, host = 'x.example') =>
    new Request(`https://${host}/`, { headers: { cookie: value } })
  expect(await readMoment(request(cookie), secret)).toBe('0123456789abcdef')
  expect(await readMoment(request(cookie, 'y.example'), secret)).toBeUndefined()
  expect(
    await readMoment(request('__Host-hermitbox-moment=../x'), secret),
  ).toBeUndefined()
  expect(
    await readMoment(
      request('__Host-hermitbox-moment=0123456789abcdef'),
      secret,
    ),
  ).toBeUndefined()
  expect(
    await momentCookie('0123456789abcdef', 0, 'x.example', secret),
  ).toContain('__Host-hermitbox-moment=; Path=/; Max-Age=0;')
})
