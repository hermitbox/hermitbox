// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the push demo allows, as plain data: how many previews and copies
 * run at once, how many pushes one address may make in an hour and everyone
 * in a month, how big a push may be, how big each sandbox is, when it stops
 * and how long it lives after its last visit. Each comes from a Worker secret or
 * variable; without one, the small default here holds. A variable can lower
 * the lifetimes, never raise them past a day after the last visit and a
 * week in all.
 *
 * It is not for keeping counts: `gate.ts` holds them, and asks `taken` how
 * many places are in use.
 */
import {
  DAY_S,
  HOUR_MS,
  HOUR_S,
  MINUTE_MS,
  MINUTE_S,
} from '../../../control/src/durations.ts'

export type Limits = {
  /** Preview sandboxes running at once, every remote together. */
  live: number
  /** Pushes one address may make in an hour. */
  perAddress: number
  /** Pushes everyone together may make in a calendar month. */
  monthly: number
  /** Versions one remote keeps; the oldest goes when a push passes it. */
  versions: number
  /** The largest push, in bytes. */
  pushBytes: number
  /** Sandbox units per preview (a unit is 512 MiB and a quarter of a core). */
  units: number
  /** Seconds without a request before a preview is stopped. */
  idleS: number
  /** Seconds a preview lives after its last visit. */
  keepS: number
  /** Seconds a first push waits for its person to confirm. */
  confirmS: number
  /** Seconds a remote lives at most from its first push, however used. */
  maxAgeS: number
  /** Visitors' own copies running at once, every remote together; past it a
   * visitor gets the shared preview. */
  copies: number
  /** Copies of a remote's newest version kept made and stopped, so a new
   * visitor waits for a start, not a fork. */
  copyPool: number
  /** Visitors' copies one address may make an hour. */
  copiesPerAddress: number
  /** Sandbox units per visitor's copy. */
  copyUnits: number
  /** Seconds without a request before a visitor's copy is stopped, which
   * frees its memory and keeps its files. */
  copyIdleS: number
}

/** The ceilings no variable raises: a preview lives a day after its last
 * visit, and a remote a week however it is used. */
export const MAX_KEEP_S = DAY_S
export const MAX_AGE_S = 7 * DAY_S

export const DEFAULT_LIMITS: Limits = {
  live: 3,
  perAddress: 3,
  monthly: 1000,
  versions: 3,
  pushBytes: 16 * 1024 * 1024,
  units: 2,
  idleS: 5 * MINUTE_S,
  keepS: DAY_S,
  confirmS: 3 * MINUTE_S,
  maxAgeS: MAX_AGE_S,
  copies: 2,
  copyPool: 1,
  copiesPerAddress: 5,
  copyUnits: 1,
  copyIdleS: 5 * MINUTE_S,
}

/** When a remote and its copies are deleted, in words: a set time after
 * the first push when `maxAgeS` ends it first, otherwise after the last visit,
 * which the caller words (`lastVisit`). */
export function deletedAfter(limits: Limits, lastVisit: string) {
  const firstPush = limits.maxAgeS <= limits.keepS
  const hours = Math.round((firstPush ? limits.maxAgeS : limits.keepS) / HOUR_S)
  return `${hours} h after ${firstPush ? 'the first push' : lastVisit}`
}

/** The window `perAddress` counts in. */
export const ADDRESS_WINDOW_MS = HOUR_MS

/** The Worker variable or secret each limit reads. */
export const VARS: Record<keyof Limits, string> = {
  live: 'PUSH_LIVE',
  perAddress: 'PUSH_PER_ADDRESS',
  monthly: 'PUSH_MONTHLY',
  versions: 'PUSH_VERSIONS',
  pushBytes: 'PUSH_MAX_BYTES',
  units: 'PUSH_UNITS',
  idleS: 'PUSH_IDLE_S',
  keepS: 'PUSH_KEEP_S',
  confirmS: 'PUSH_CONFIRM_S',
  maxAgeS: 'PUSH_MAX_AGE_S',
  copies: 'PUSH_COPIES',
  copyPool: 'PUSH_COPY_POOL',
  copiesPerAddress: 'PUSH_COPIES_PER_ADDRESS',
  copyUnits: 'PUSH_COPY_UNITS',
  copyIdleS: 'PUSH_COPY_IDLE_S',
}

/** The limits from the Worker's variables, each a default where it is absent
 * or not a positive whole number. */
export function readLimits(vars: object): Limits {
  const limits = { ...DEFAULT_LIMITS }
  for (const [key, name] of Object.entries(VARS)) {
    const value = Number((vars as Record<string, unknown>)[name])
    if (Number.isInteger(value) && value > 0)
      limits[key as keyof Limits] = value
  }
  limits.keepS = Math.min(limits.keepS, MAX_KEEP_S)
  limits.maxAgeS = Math.min(limits.maxAgeS, MAX_AGE_S)
  return limits
}

/** How long a place is held for a copy or preview that is starting. */
export const STARTING_MS = 2 * MINUTE_MS

/** A place held for a start: when, and the sandbox once it is known. */
export type Hold = { at: number; sandbox?: string }

/** Places taken: sandboxes Hermitbox lists as running, plus places held
 * for starts it doesn't list yet, leaving out `freed`, a sandbox about to
 * be deleted whose place is being reused. A hold ends once Hermitbox lists
 * its sandbox, known by its id or by the hold's token in its labels
 * (`heldBy`), so a sandbox listed before its id reached the gate is counted
 * once, and a stop after that frees the place at once; holds past
 * `STARTING_MS` are dropped. */
export function taken(
  holds: Map<string, Hold>,
  running: string[],
  now: number,
  freed?: string,
  heldBy: Iterable<string> = [],
) {
  const listed = new Set(running)
  const listedTokens = new Set(heldBy)
  for (const [token, hold] of holds)
    if (
      hold.at < now - STARTING_MS ||
      listedTokens.has(token) ||
      (hold.sandbox && listed.has(hold.sandbox))
    )
      holds.delete(token)
  if (freed) listed.delete(freed)
  return (
    listed.size +
    [...holds.values()].filter(
      (hold) => !hold.sandbox || hold.sandbox !== freed,
    ).length
  )
}
