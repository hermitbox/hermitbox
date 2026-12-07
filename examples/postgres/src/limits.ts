// SPDX-License-Identifier: Apache-2.0
/**
 * The demo's limits, in one place: how long a visitor's databases live, how
 * many there may be, and how much one statement may send or return.
 */
import {
  DAY_MS as DAY,
  HOUR_MS as HOUR,
  SECOND_MS as SECOND,
} from '../../../control/src/durations.ts'

const MIB = 1024 * 1024

export const limits = {
  /** A visitor's databases, and everything they stored, are deleted this long after their last use. */
  lifetimeMs: 24 * HOUR,
  /** A database nobody sends a statement to is put to sleep after this long. */
  idleMs: 60 * SECOND,
  /** Databases one visitor may hold: the first and its forks. */
  databasesPerVisitor: 4,
  /** Pages one database may store, past which it refuses statements. */
  storedBytes: 96 * MIB,
  /** The longest statement taken. */
  statementBytes: 16 * 1024,
  /** The largest wire-protocol frame a bridge may send (`src/wire.ts`). */
  wireFrameBytes: MIB,
  /** Rows sent back per result; the count says how many there were. */
  rowsShown: 100,
  /** Visitors the whole demo admits in an hour. */
  visitorsPerHour: 60,
  /** Visitors one address may start in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR,
} as const

/** PGlite's starting memory: its module needs 16 MiB, Postgres a little more. */
export const INITIAL_MEMORY = 32 * MIB

/** How far a visitor's last use must move before it is written and their databases renewed: not
 * on every statement. */
export const RENEW_STEP_MS = 60 * SECOND

/** The Worker's variables that bound the demo (`wrangler.toml`), each a positive whole number
 * set as a secret at deploy; where one is absent or not such a number, a small, harmless default
 * from `DEFAULTS` holds. */
export const VARS = {
  /** Databases alive at once across every visitor. */
  liveDatabases: 'POSTGRES_LIVE_DATABASES',
  /** Days a database lives at most from when it was made, however often it is used. */
  maxAgeDays: 'POSTGRES_MAX_AGE_DAYS',
  /** Databases alive at once from one address, across its visitors. */
  addressDatabases: 'POSTGRES_ADDRESS_DATABASES',
} as const

const DEFAULTS: Record<keyof typeof VARS, number> = {
  liveDatabases: 20,
  maxAgeDays: 2,
  addressDatabases: limits.databasesPerVisitor,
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
    liveDatabases: read('liveDatabases'),
    maxAgeDays,
    addressDatabases: read('addressDatabases'),
    maxAgeMs: maxAgeDays * DAY,
  }
}
