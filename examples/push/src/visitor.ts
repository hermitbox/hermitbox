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
export const COOKIE = 'hermitbox-copy'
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
export const MOMENT_COOKIE = 'hermitbox-moment'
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

/** The visitor a request's cookie names, if it names one. */
export function readVisitor(request: Request) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, value] = part.trim().split('=')
    if (name === COOKIE && value && VISITOR.test(value)) return value
  }
  return undefined
}

/** The moment a request's cookie asks for, if it names one. */
export function readMoment(request: Request) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, value] = part.trim().split('=')
    if (name === MOMENT_COOKIE && value && MOMENT_ID.test(value)) return value
  }
  return undefined
}

/** The cookie a moment's link sets for ten minutes, or clears with 0. */
export function momentCookie(moment: string, maxAgeS: number, path = '/') {
  return `${MOMENT_COOKIE}=${moment}; Path=${path}; Max-Age=${maxAgeS}; HttpOnly; Secure; SameSite=Lax`
}

export const newVisitor = () => crypto.randomUUID().replaceAll('-', '')

/** The cookie that keeps a visitor's copy theirs. */
export function visitorCookie(visitor: string, maxAgeS: number, path = '/') {
  return `${COOKIE}=${visitor}; Path=${path}; Max-Age=${maxAgeS}; HttpOnly; Secure; SameSite=Lax`
}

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
export function barHtml(bar: Bar, prefix = '') {
  const buttons =
    bar.kind === 'own'
      ? form(`${prefix}${MOMENT_PATH}`, 'Pass on this moment') +
        form(`${prefix}${START_OVER_PATH}`, 'Start over')
      : ''
  const check = bar.kind === 'pending' ? pendingCheck(bar, prefix) : ''
  return `<div id="hermitbox-bar" style="${STYLE}"><span id="hermitbox-say" style="flex:1 1 20em">${escapeHtml(barText(bar))}</span>${buttons}${check}</div>`
}

/** A value for an inline script: JSON with `<` escaped, so no string can
 * close the script element. */
const scriptValue = (value: unknown) =>
  JSON.stringify(value).replaceAll('<', '\\u003c')

/** The check's own page, with the moment it asks for when there is one. */
export const checkPath = (moment?: string, prefix = '') => {
  const base = `${prefix}${CHECK_PATH}`
  return moment ? `${base}?moment=${encodeURIComponent(moment)}` : base
}

/** What a pending bar adds: the person check in a frame of the Worker's
 * own page, so the app's own Content-Security-Policy and scripts don't
 * touch it, and a link to the same page in case the app's policy refuses
 * the frame. */
function pendingCheck(bar: Extract<Bar, { kind: 'pending' }>, prefix = '') {
  const src = escapeHtml(checkPath(bar.moment, prefix))
  return `<iframe src="${src}" title="Person check" style="border:0;width:300px;height:65px;background:transparent"></iframe><a href="${src}" style="color:#9cf">open it here</a>`
}

/** The Worker's page that runs the person check: Turnstile, shown only
 * when Cloudflare asks for an interaction; its token asks for the copy,
 * then the visitor's page (the frame's parent, or this page) opens it. A
 * request without JavaScript never gets a copy, which keeps link previewers
 * and crawlers out of the copies. */
export function checkPage(siteKey: string, moment?: string, prefix = '') {
  const options = scriptValue({
    siteKey,
    moment,
    path: `${prefix}${COPY_PATH}`,
    root: prefix ? `${prefix}/` : '/',
  })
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
          // The page the bar is on is this frame's parent, which may
          // itself be framed by another site.
          if (parent === self) location.replace(a.to || o.root)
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
export function momentPage(link: string, back = '/') {
  const safe = escapeHtml(link)
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pass on this moment</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:40em;margin:3em auto;padding:0 16px">
<h1 style="font-size:1.3em">Your copy, as it is now, is saved</h1>
<p>Anyone who opens this link gets their own copy of it, data included. What they change stays theirs, and yours stays yours.</p>
<p><input readonly value="${safe}" style="width:100%;font:inherit;padding:6px" onclick="this.select()"></p>
<p><a href="${escapeHtml(back)}">Back to your copy</a></p>`
}
