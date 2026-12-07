/**
 * The demo's limits, in one place: how many pages a browser keeps, how long
 * it lives, and how many browsers and pages the whole demo serves.
 */
import {
  DAY_MS as DAY,
  HOUR_MS as HOUR,
  SECOND_MS as SECOND,
} from '../../../control/src/durations.ts'

const MIB = 1024 * 1024

export const limits = {
  /** A browser and every page it stored are deleted this long after its last use. */
  lifetimeMs: 24 * HOUR,
  /** Pages a browser keeps, newest first; an older one is dropped for a new one. */
  pagesKept: 20,
  /** Screenshot bytes a browser keeps in all; the oldest go first past it. */
  storedBytes: 32 * MIB,
  /** The largest screenshot kept: the engine's is 1280×720, far under it. */
  pngBytes: 4 * MIB,
  /** How a screenshot is stored: rows of at most this many bytes. */
  partBytes: 512 * 1024,
  /** Pages one browser may load in an hour. */
  pagesPerBrowserHour: 30,
  /** The longest address taken. */
  urlChars: 2048,
  /** How long a page may take, past the engine's own 15 s deadline. */
  pageTimeoutMs: 20 * SECOND,
  /** Browsers the whole demo makes in an hour. */
  browsersPerHour: 40,
  /** Browsers one address may make in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR,
} as const

/** How far a browser's last use must move before its deadline is moved. */
export const RENEW_STEP_MS = 60 * SECOND

/** The Worker's variables that bound the demo (`wrangler.toml`), each a positive whole number
 * set as a secret at deploy; where one is absent or not such a number, a small, harmless default
 * from `DEFAULTS` holds. */
export const VARS = {
  /** Browsers alive at once across every visitor. */
  liveBrowsers: 'BROWSER_LIVE_BROWSERS',
  /** Days a browser lives at most from when it was made, however often it is used. */
  maxAgeDays: 'BROWSER_MAX_AGE_DAYS',
  /** Browsers alive at once from one address. */
  addressBrowsers: 'BROWSER_ADDRESS_BROWSERS',
  /** Pages the whole demo loads in a day (UTC), every browser together. */
  pagesPerDay: 'BROWSER_PAGES_PER_DAY',
} as const

const DEFAULTS: Record<keyof typeof VARS, number> = {
  liveBrowsers: 20,
  maxAgeDays: 2,
  addressBrowsers: 2,
  pagesPerDay: 50,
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
    maxAgeDays,
    addressBrowsers: read('addressBrowsers'),
    pagesPerDay: read('pagesPerDay'),
    maxAgeMs: maxAgeDays * DAY,
  }
}

/** The start of `now`'s day, UTC: the daily page budget counts from here. */
export function dayStart(now: number): number {
  return Math.floor(now / DAY) * DAY
}
