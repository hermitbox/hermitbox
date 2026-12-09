// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The demo's limits, in one place: what one database's sandbox may use, how
 * long a database lives, and how much the whole demo holds at once and makes
 * in an hour. The counts a deploy may change come from the Worker's variables
 * (`VARS`), with small defaults without them.
 *
 * Not for enforcing them: the gate (gate.ts), each database (database.ts) and
 * Hermitbox itself do that.
 */
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  SECOND_MS,
} from '../../../control/src/durations.ts'

const MIB = 1024 * 1024

export const limits = {
  /** The sandbox's memory ceiling: one unit of the host (512 MiB unless the
   * host sets another unit), which a sandbox counts against the host only
   * while it is awake. An idle Postgres here uses about 20 MiB of it. */
  memoryMb: 512,
  /** Processes and threads in the sandbox: Postgres's own and twenty
   * connections' with room to spare. */
  pids: 128,
  /** Hermitbox sleeps the sandbox after this long with no command and no
   * open connection; the next of either wakes it. */
  idleS: 60,
  /** The longest one query from the page may run, in Postgres's own
   * `statement_timeout`, and the command around it. */
  statementMs: 10 * SECOND_MS,
  commandS: 30,
  /** The longest SQL the page may send at once. */
  sqlChars: 4000,
  /** How much of a query's output goes back to the page. */
  outputChars: 16_000,
  /** What a database's data directory may hold, as Hermitbox measures it,
   * before the database is deleted: a bound on the host's disk however its
   * owner fills it. A new database holds about 121 MB. */
  dataBytes: 512 * MIB,
  /** How often a database's size and its wakes are read while it lives. */
  checkMs: 10 * MINUTE_MS,
  /** A database and its sandbox are deleted this long after its last use:
   * a visit to its page, a query, or a connection that woke it. */
  lifetimeMs: DAY_MS,
  /** Databases the whole demo makes in an hour, forks included. */
  perHour: 40,
  /** Databases one address may make in `perAddressWindowMs`. */
  perAddress: 6,
  perAddressWindowMs: HOUR_MS,
  /** The wakes a database keeps to show. */
  wakesShown: 5,
} as const

/** How far a database's last use must move before its deadline is moved. */
export const RENEW_STEP_MS = MINUTE_MS

/** The Worker's variables that bound the demo (`wrangler.toml`), each a
 * positive whole number set as a secret at deploy; where one is absent or not
 * such a number, the default in `DEFAULTS` holds. */
export const VARS = {
  /** Databases alive at once across every visitor, awake or asleep. */
  live: 'POSTGRES_LIVE',
  /** Databases alive at once from one address, forks included. */
  address: 'POSTGRES_ADDRESS',
  /** Databases awake at once that the page may make or wake: each holds one
   * unit of the host while it is awake. */
  awake: 'POSTGRES_AWAKE',
  /** Days a database lives at most from when it was made, however often it is used. */
  maxAgeDays: 'POSTGRES_MAX_AGE_DAYS',
} as const

const DEFAULTS: Record<keyof typeof VARS, number> = {
  live: 40,
  address: 3,
  awake: 3,
  maxAgeDays: 3,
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
    live: read('live'),
    address: read('address'),
    awake: read('awake'),
    maxAgeDays,
    maxAgeMs: maxAgeDays * DAY_MS,
  }
}

/** When a database is deleted unless used, and at the latest (`maxAt`). */
export function deadlines(
  now: number,
  maxAt: number,
): { expiresAt: number; maxAt: number } {
  return { expiresAt: Math.min(now + limits.lifetimeMs, maxAt), maxAt }
}

/** The deadline after a use at `now`: moved to `lifetimeMs` from then, never
 * past `maxAt` and never earlier than it was; unchanged when the last move
 * was under `RENEW_STEP_MS` ago, so a page that polls writes once a minute. */
export function renewed(
  meta: { expiresAt: number; maxAt: number; renewedAt: number },
  now: number,
): { expiresAt: number; renewedAt: number } | undefined {
  if (now - meta.renewedAt < RENEW_STEP_MS) return undefined
  const next = Math.min(now + limits.lifetimeMs, meta.maxAt)
  return { renewedAt: now, expiresAt: Math.max(next, meta.expiresAt) }
}
