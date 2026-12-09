// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the MCP demo allows, as plain data: how many sandboxes are awake at once, how many URLs
 * one address and everyone may get in an hour, how many sandboxes one URL holds, when a sandbox
 * sleeps and rests, and how long a URL lives. Each comes from a Worker variable or secret; without
 * one, the small default here holds. A variable can lower the lifetimes, never raise them past a
 * day after the last call and a week in all.
 *
 * It is not for keeping counts: `gate.ts` holds them.
 */
import { DAY_S, HOUR_MS, MINUTE_S } from '../../../control/src/durations.ts'

export type Limits = {
  /** Sandboxes awake at once, every URL together: each holds one unit of the host. */
  awake: number
  /** URLs one address may get in `windowMs`. */
  perAddress: number
  /** URLs everyone together may get in `windowMs`. */
  hourly: number
  /** URLs kept at once, every visitor together. */
  urls: number
  /** Sandboxes one URL holds at once: its first and one fork or new one. */
  sandboxes: number
  /** Seconds without a call before Hermitbox puts a sandbox to sleep (its `idle` timer). */
  idleS: number
  /** Seconds asleep before a sandbox rests: its files go to the host's store, its place is freed. */
  restS: number
  /** Seconds a URL and its sandboxes live after the last call. */
  keepS: number
  /** Seconds a URL lives at most, however it is used. */
  maxAgeS: number
  windowMs: number
}

/** The ceilings no variable raises: a day after the last call, a week in all. */
export const MAX_KEEP_S = DAY_S
export const MAX_AGE_S = 7 * DAY_S

export const DEFAULT_LIMITS: Limits = {
  awake: 2,
  perAddress: 5,
  hourly: 40,
  urls: 50,
  sandboxes: 2,
  idleS: MINUTE_S,
  restS: 10 * MINUTE_S,
  keepS: MAX_KEEP_S,
  maxAgeS: MAX_AGE_S,
  windowMs: HOUR_MS,
}

/** The variable each limit is read from. */
export const VARS: Record<keyof Limits, string> = {
  awake: 'MCP_AWAKE',
  perAddress: 'MCP_PER_ADDRESS',
  hourly: 'MCP_HOURLY',
  urls: 'MCP_URLS',
  sandboxes: 'MCP_SANDBOXES',
  idleS: 'MCP_IDLE_S',
  restS: 'MCP_REST_S',
  keepS: 'MCP_KEEP_S',
  maxAgeS: 'MCP_MAX_AGE_S',
  windowMs: 'MCP_WINDOW_MS',
}

/** The Worker variables the limits are read from (`VARS`). */
export type LimitVars = { [name: `MCP_${string}`]: string | undefined }

/** The limits from `env`: a positive whole number replaces a default; anything else is ignored. */
export function readLimits(env: LimitVars): Limits {
  const limits = { ...DEFAULT_LIMITS }
  for (const key of Object.keys(VARS) as (keyof Limits)[]) {
    const value = Number(env[VARS[key] as `MCP_${string}`])
    if (Number.isInteger(value) && value > 0) limits[key] = value
  }
  limits.keepS = Math.min(limits.keepS, MAX_KEEP_S)
  limits.maxAgeS = Math.min(limits.maxAgeS, MAX_AGE_S)
  return limits
}
