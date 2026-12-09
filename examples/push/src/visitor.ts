// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The parts of a visitor's own copy that need no Hermitbox and no Durable
 * Object: the cookie that names the visitor, which sandbox a visit goes to,
 * which copies have gone quiet, and the bar a copy's pages carry.
 *
 * It is not for making or stopping copies (`copies.ts`) or for keeping their
 * records (`remote.ts`).
 */
import { SECOND_MS } from '../../../control/src/durations.ts'
import type { Run } from './preview.ts'

/** The cookie naming a visitor, on each preview host alone. */
export const COOKIE = '__Host-hermitbox-copy'
/** Paths under a preview host that the Worker answers itself; an app never
 * sees them. */
export const RESERVED = '/.hermitbox/'
export const MOMENT_PATH = `${RESERVED}moment`
export const START_OVER_PATH = `${RESERVED}start-over`
/** Where a page's passed person check asks for the visitor's copy, and
 * the Worker's page that runs the check. */
export const COPY_PATH = `${RESERVED}copy`
export const CHECK_PATH = `${RESERVED}check`
/** The cookie a moment's link leaves for the page at `/` to ask for a copy
 * of that moment. */
export const MOMENT_COOKIE = '__Host-hermitbox-moment'
const MOMENT_ID = /^[0-9a-f]{16}$/
/** Turnstile's script (developers.cloudflare.com/turnstile/get-started/). */
const TURNSTILE_SCRIPT =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=hermitboxCopy'

/** A visitor's own copy of one version of a remote, or of a moment. */
export type Copy = {
  sandbox: string
  origin: string
  /** The version it was made from. */
  n: number
  /** The commit it runs and how, which a moment of it keeps. */
  commit: string
  run: Run
  /** The moment it was made from, when it was. */
  moment?: string
  /** When it last served a request. */
  at: number
  /** Whether it was started and the alarm hasn't stopped it since. */
  running: boolean
  /** When a visit last gave it another day. */
  extendedAt: number
}

/** A copy made and stopped ahead of a visitor, for a version. */
export type Pooled = { sandbox: string; origin: string; n: number }

/** A snapshot of a visitor's copy that a link hands on: each person who
 * opens it gets a copy of it. */
export type Moment = {
  snapshot: string
  /** The copy it was taken from, which keeps the snapshot alive. */
  sandbox: string
  /** The version it was taken from, its commit and how it runs, kept here
   * so the moment outlives the version's record. */
  n: number
  commit: string
  run: Run
  at: number
}

/** Whether the gate gave a copy a place to run. */
export type Place = 'ok' | Exclude<Shared, 'none'>

const VISITOR = /^[0-9a-f]{32}$/
const MAC_HEX = /^[0-9a-f]{64}$/
const ENCODER = new TextEncoder()

type CookieKind = 'copy' | 'moment'

async function importCookieKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

function cookiePayload(host: string, kind: CookieKind, value: string) {
  return ENCODER.encode(`hermitbox:push:${kind}:${host.toLowerCase()}:${value}`)
}

async function signCookieValue(
  secret: string,
  host: string,
  kind: CookieKind,
  value: string,
): Promise<string> {
  const key = await importCookieKey(secret)
  const mac = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, cookiePayload(host, kind, value)),
  )
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${value}.${hex}`
}

async function verifyCookieValue(
  secret: string,
  host: string,
  kind: CookieKind,
  raw: string,
  pattern: RegExp,
): Promise<string | undefined> {
  if (!secret) return undefined
  const dot = raw.indexOf('.')
  if (dot <= 0) return undefined
  const value = raw.slice(0, dot)
  const hex = raw.slice(dot + 1)
  if (!pattern.test(value) || !MAC_HEX.test(hex)) return undefined
  const sig = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    sig[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  const key = await importCookieKey(secret)
  const ok = await crypto.subtle.verify(
    'HMAC',
    key,
    sig,
    cookiePayload(host, kind, value),
  )
  return ok ? value : undefined
}

async function readSignedCookie(
  request: Request,
  cookieName: string,
  secret: string,
  kind: CookieKind,
  pattern: RegExp,
): Promise<string | undefined> {
  if (!secret) return undefined
  const host = new URL(request.url).host
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    if (trimmed.slice(0, eq) !== cookieName) continue
    const verified = await verifyCookieValue(
      secret,
      host,
      kind,
      trimmed.slice(eq + 1),
      pattern,
    )
    if (verified) return verified
  }
  return undefined
}

/** The visitor a request's cookie names, if it carries a valid host-bound signature. */
export function readVisitor(
  request: Request,
  secret: string,
): Promise<string | undefined> {
  return readSignedCookie(request, COOKIE, secret, 'copy', VISITOR)
}

/** The moment a request's cookie asks for, if it carries a valid host-bound signature. */
export function readMoment(
  request: Request,
  secret: string,
): Promise<string | undefined> {
  return readSignedCookie(request, MOMENT_COOKIE, secret, 'moment', MOMENT_ID)
}

/** The cookie a moment's link sets for ten minutes, or clears with 0. */
export async function momentCookie(
  moment: string,
  maxAgeS: number,
  host: string,
  secret: string,
): Promise<string> {
  const value =
    maxAgeS <= 0 ? '' : await signCookieValue(secret, host, 'moment', moment)
  return `${MOMENT_COOKIE}=${value}; Path=/; Max-Age=${Math.max(0, maxAgeS)}; HttpOnly; Secure; SameSite=Lax`
}

export const newVisitor = () => crypto.randomUUID().replaceAll('-', '')

/** The cookie that keeps a visitor's copy theirs, bound to this host. */
export async function visitorCookie(
  visitor: string,
  maxAgeS: number,
  host: string,
  secret: string,
): Promise<string> {
  const value = await signCookieValue(secret, host, 'copy', visitor)
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAgeS}; HttpOnly; Secure; SameSite=Lax`
}

/** Whether a request comes from a page on its own preview host. Every
 * preview shares the site, so another preview's form or fetch carries this
 * host's cookie; it is told apart by Sec-Fetch-Site, which says so even when
 * an app's page sends no referrer and turns its Origin into `null`, and by
 * the Origin where a browser sends no Sec-Fetch-Site. */
export function fromPage(request: Request) {
  const site = request.headers.get('sec-fetch-site')
  if (site !== null) return site === 'same-origin'
  return request.headers.get('origin') === new URL(request.url).origin
}

/** Only this host's own pages may frame a page the bar is on, so another
 * preview can't lay a decoy over its buttons; the app's own policy, if it
 * has one, still holds beside it. */
export const FRAMED_BY_SELF = "frame-ancestors 'self'"

/** A browser opening a page, the one kind of request that makes a copy: a
 * picture or a script that comes without the cookie goes to the shared
 * preview instead of making a second copy beside the first. */
export function isNavigation(request: Request) {
  if (request.method !== 'GET') return false
  const mode = request.headers.get('sec-fetch-mode')
  if (mode) return mode === 'navigate'
  return (request.headers.get('accept') ?? '').includes('text/html')
}

/** Whether a visitor's copy serves a visit to version `wanted` (0 for the
 * newest): the newest link keeps whatever copy they have, so their changes
 * stay theirs; a version's own link wants a copy of that version. */
export function serves(copy: Copy | undefined, wanted: number) {
  if (!copy) return false
  return wanted === 0 || (copy.n === wanted && !copy.moment)
}

export type Choice =
  | { kind: 'pool'; pooled: Pooled }
  | { kind: 'fork' }
  | { kind: 'shared'; reason: Shared }

/** Why a visitor gets the shared preview: every copy is in use, their
 * address made its copies for the hour, or the version has nothing to copy
 * from. */
export type Shared = 'full' | 'address' | 'none'

/** How a visitor without a copy gets one: a pooled one of the version, a
 * fork, or the shared preview when the version has nothing to copy from or
 * the gate gave no place (`Gate.place`). */
export function choose(options: {
  place: Place
  pool: Pooled[]
  n: number
  copyable: boolean
}): Choice {
  if (!options.copyable) return { kind: 'shared', reason: 'none' }
  if (options.place !== 'ok') return { kind: 'shared', reason: options.place }
  const pooled = options.pool.find((each) => each.n === options.n)
  return pooled ? { kind: 'pool', pooled } : { kind: 'fork' }
}

/** The running copies nobody has used for `idleS`, and when the next one
 * goes quiet if nothing uses it. */
export function quiet(
  copies: Record<string, { at: number; running: boolean }>,
  idleS: number,
  now: number,
) {
  const idleMs = idleS * SECOND_MS
  const stop: string[] = []
  let next: number | undefined
  for (const [visitor, copy] of Object.entries(copies)) {
    if (!copy.running) continue
    const due = copy.at + idleMs
    if (due <= now) stop.push(visitor)
    else next = Math.min(next ?? due, due)
  }
  return { stop, next }
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] as string,
  )

const STYLE = [
  'position:fixed',
  'left:12px',
  'right:12px',
  'bottom:12px',
  'z-index:2147483647',
  'display:flex',
  'flex-wrap:wrap',
  'gap:8px',
  'align-items:center',
  'padding:8px 12px',
  'border:1px solid #333',
  'background:#111',
  'color:#eee',
  'font:13px/1.4 system-ui,sans-serif',
].join(';')
const BUTTON =
  'font:inherit;padding:4px 10px;border:1px solid #555;border-radius:0;background:#222;color:#eee;cursor:pointer'

function form(path: string, label: string) {
  return `<form method="post" action="${path}" style="margin:0"><button style="${BUTTON}">${label}</button></form>`
}

/** What the bar says. */
export type Bar =
  | { kind: 'own'; others: number; hours: number; moment: boolean }
  | { kind: 'shared'; reason: Shared; cap: number }
  /** The shared preview while the page passes a person check and asks for
   * the visitor's own copy, of a moment when it names one. */
  | { kind: 'pending'; siteKey: string; moment?: string }

const SHARED =
  'this is the shared preview: what you change here, others see too.'

export function barText(bar: Bar) {
  if (bar.kind === 'pending')
    return 'This is the shared preview for a moment, while your own copy is made.'
  if (bar.kind === 'shared') {
    if (bar.reason === 'full')
      return `All ${bar.cap} private copies are in use right now, so ${SHARED}`
    if (bar.reason === 'address')
      return `You have made your copies for this hour, so ${SHARED}`
    return `This version has no private copies, so ${SHARED}`
  }
  const others =
    bar.others === 0
      ? 'Nobody else has one yet.'
      : bar.others === 1
        ? '1 other person has their own.'
        : `${bar.others} other people have their own.`
  const from = bar.moment
    ? 'This copy started from a moment someone passed on, and is yours.'
    : 'This copy is yours.'
  return `${from} ${others} It stops when you leave and is deleted ${bar.hours} h after your last visit.`
}

/** The bar, as HTML for the end of a page's body. */
export function barHtml(bar: Bar) {
  const buttons =
    bar.kind === 'own'
      ? form(MOMENT_PATH, 'Pass on this moment') +
        form(START_OVER_PATH, 'Start over')
      : ''
  const check = bar.kind === 'pending' ? pendingCheck(bar) : ''
  return `<div id="hermitbox-bar" style="${STYLE}"><span id="hermitbox-say" style="flex:1 1 20em">${escapeHtml(barText(bar))}</span>${buttons}${check}</div>`
}

/** A value for an inline script: JSON with `<` escaped, so no string can
 * close the script element. */
const scriptValue = (value: unknown) =>
  JSON.stringify(value).replaceAll('<', '\\u003c')

/** The check's own page, with the moment it asks for when there is one. */
export const checkPath = (moment?: string) =>
  moment ? `${CHECK_PATH}?moment=${encodeURIComponent(moment)}` : CHECK_PATH

/** What a pending bar adds: the person check in a frame of the Worker's
 * own page, so the app's own Content-Security-Policy and scripts don't
 * touch it, and a link to the same page in case the app's policy refuses
 * the frame. */
function pendingCheck(bar: Extract<Bar, { kind: 'pending' }>) {
  const src = escapeHtml(checkPath(bar.moment))
  return `<iframe src="${src}" title="Person check" style="border:0;width:300px;height:65px;background:transparent"></iframe><a href="${src}" style="color:#9cf">open it here</a>`
}

/** The Worker's page that runs the person check: Turnstile, shown only
 * when Cloudflare asks for an interaction; its token asks for the copy,
 * then the visitor's page (the frame's parent, or this page) opens it. A
 * request without JavaScript never gets a copy, which keeps link previewers
 * and crawlers out of the copies. */
export function checkPage(siteKey: string, moment?: string) {
  const options = scriptValue({ siteKey, moment, path: COPY_PATH })
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your own copy</title>
<body style="margin:0;overflow:hidden;font:13px/1.4 system-ui,sans-serif;color:#eee;background:transparent">
<div id="check"></div><span id="say"></span>
<script>
function hermitboxCopy() {
  var o = ${options}, say = document.getElementById('say')
  turnstile.render('#check', {
    sitekey: o.siteKey,
    appearance: 'interaction-only',
    callback: function (token) {
      fetch(o.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: token, moment: o.moment }),
      })
        .then(function (r) { return r.json() })
        .then(function (a) {
          if (!a.ok) return (say.textContent = a.text)
          // The page the bar is on is this frame's parent.
          if (parent === self) location.replace(a.to || '/')
          else if (a.to) parent.location.replace(a.to)
          else parent.location.reload()
        })
        .catch(function () { say.textContent = 'Your own copy could not be made.' })
    },
  })
}
</script><script src="${TURNSTILE_SCRIPT}" async defer></script>`
}

/** The page a "pass on this moment" answers with: the link to hand on. */
export function momentPage(link: string) {
  const safe = escapeHtml(link)
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pass on this moment</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:40em;margin:3em auto;padding:0 16px">
<h1 style="font-size:1.3em">Your copy, as it is now, is saved</h1>
<p>Anyone who opens this link gets their own copy of it, data included. What they change stays theirs, and yours stays yours.</p>
<p><input readonly value="${safe}" style="width:100%;font:inherit;padding:6px" onclick="this.select()"></p>
<p><a href="/">Back to your copy</a></p>`
}
