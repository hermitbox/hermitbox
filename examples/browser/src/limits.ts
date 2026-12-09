/**
 * The demo's limits, in one place: how long a browser is kept, how many the demo keeps and runs
 * at once, the size of each, and the bounds on what a visitor's page may send.
 *
 * Not for: the host's own limits, which its Hermitbox enforces (`units`, the project's caps).
 */
import {
  DAY_MS as DAY,
  HOUR_MS as HOUR,
  MINUTE_MS as MINUTE,
  SECOND_MS as SECOND,
} from '../../../control/src/durations.ts'

export const limits = {
  /** A browser is deleted this long after its last use. */
  lifetimeMs: 24 * HOUR,
  /** How long a browser stays awake after its last page closes, so a reload finds it awake. */
  sleepAfterMs: 20 * SECOND,
  /** How long a page may show the browser untouched before it sleeps, so an open tab left
   * behind doesn't hold the host's memory. */
  idleMs: 10 * MINUTE,
  /** Browsers the whole demo makes in an hour. */
  browsersPerHour: 40,
  /** Browsers one address may make in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR,
  /** Tabs a browser keeps open; a new one past it is refused. */
  tabs: 8,
  /** The longest address taken. */
  urlChars: 2048,
  /** The longest text one message may type. */
  textChars: 1000,
  /** The longest message a page may send. */
  messageChars: 4096,
  /** The largest scroll one wheel message may ask for, in CSS pixels. */
  wheelStep: 2000,
  /** The smallest and largest view a page may ask for, in CSS pixels. */
  viewMin: 200,
  viewWidth: 1600,
  viewHeight: 1200,
  /** The screencast's JPEG quality: Chromium's own encoder, 0 to 100. */
  quality: 70,
  /** How long waking, starting or making a browser may take before the page is told it failed. */
  readyMs: 90 * SECOND,
} as const

/** The host's template each browser is made from (`host/template.ts` makes it). */
export const TEMPLATE = 'browser-demo'

/** How far a browser's last use must move before its deadline is moved. */
export const RENEW_STEP_MS = MINUTE

/** The Worker's variables that bound the demo (`wrangler.toml`), each a positive whole number
 * set as a secret at deploy; where one is absent or not such a number, a small, harmless default
 * from `DEFAULTS` holds. */
export const VARS = {
  /** Browsers in the host's memory at once, awake or asleep: the host's measured room. */
  liveBrowsers: 'BROWSER_LIVE_BROWSERS',
  /** Browsers kept at once in all, most of them stopped, with only their files on the host. */
  keptBrowsers: 'BROWSER_KEPT_BROWSERS',
  /** Browsers kept at once from one address. */
  addressBrowsers: 'BROWSER_ADDRESS_BROWSERS',
  /** Days a browser lives at most from when it was made, however often it is used. */
  maxAgeDays: 'BROWSER_MAX_AGE_DAYS',
  /** The host's units each browser is made with. */
  units: 'BROWSER_UNITS',
} as const

const DEFAULTS: Record<keyof typeof VARS, number> = {
  liveBrowsers: 2,
  keptBrowsers: 10,
  addressBrowsers: 2,
  maxAgeDays: 2,
  units: 1,
}

export type Bounds = Record<keyof typeof VARS, number> & { maxAgeMs: number }

/** The demo's bounds, from the Worker's variables. */
export function bounds(vars: object): Bounds {
  const read = (key: keyof typeof VARS) => {
    const value = Number((vars as Record<string, unknown>)[VARS[key]])
    return Number.isInteger(value) && value > 0 ? value : DEFAULTS[key]
  }
  const maxAgeDays = read('maxAgeDays')
  return {
    liveBrowsers: read('liveBrowsers'),
    keptBrowsers: read('keptBrowsers'),
    addressBrowsers: read('addressBrowsers'),
    maxAgeDays,
    units: read('units'),
    maxAgeMs: maxAgeDays * DAY,
  }
}
