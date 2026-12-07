// SPDX-License-Identifier: Apache-2.0
/**
 * The demo's limits, in one place: how long a visitor's databases live, how
 * many there may be, and how much one statement may send or return.
 */
import {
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

/** Databases alive at once across every visitor, when the Worker's variable doesn't say: a
 * small, harmless default. */
export const DEFAULT_LIVE_DATABASES = 20
/** The Worker's variable that sets it (`wrangler.toml`). */
export const LIVE_DATABASES_VAR = 'POSTGRES_LIVE_DATABASES' as const

/** The ceiling on live databases, from the Worker's variables; the default where it is absent
 * or not a positive whole number. */
export function liveDatabases(vars: Record<string, unknown>): number {
  const value = Number(vars[LIVE_DATABASES_VAR])
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_LIVE_DATABASES
}
