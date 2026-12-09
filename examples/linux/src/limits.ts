// SPDX-License-Identifier: Apache-2.0
/**
 * The demo's limits, as plain data and pure functions: how many machines may be awake at once
 * across every visitor, how often one address and everyone together may start a machine, how
 * long a visitor's machines are kept, and how big each is. The values come from the Worker's
 * variables; the defaults here are small and harmless. Holding the ledger is `capacity.ts`'s job.
 *
 * Not for what a visitor holds (`timeline.ts`) or for calling Hermitbox (`hermitbox.ts`).
 */

import {
  DAY_MS,
  DAY_S,
  HOUR_MS,
  MINUTE_MS,
  MINUTE_S,
  SECOND_MS,
} from '../../../control/src/durations.ts'

export type Limits = {
  /** Machines awake at once, every visitor together. Asleep, a machine holds no room. */
  running: number
  /** First machines one address may start in an hour. */
  startsPerHour: number
  /** First machines everyone together may start in a day. */
  startsPerDay: number
  /** Snapshots a visitor keeps; the oldest goes when one more is taken. */
  snapshots: number
  /** Seconds without a key before an open page's machine sleeps. */
  idleS: number
  /** Seconds after the last page closes before its machines sleep. */
  awayS: number
  /** Seconds a visitor's machines are kept after their last visit. */
  keepS: number
  /** Seconds a visitor's machines are kept at most, however often they come back. */
  maxAgeS: number
  /** Verbs (snapshot, rewind, fork, sleep, close) one visitor may run in ten minutes. */
  verbsPerWindow: number
  cpuMillis: number
  memoryMb: number
  pidsLimit: number
}

export const DEFAULT_LIMITS: Limits = {
  running: 4,
  startsPerHour: 3,
  startsPerDay: 200,
  snapshots: 6,
  idleS: 5 * MINUTE_S,
  awayS: MINUTE_S,
  keepS: DAY_S,
  maxAgeS: 7 * DAY_S,
  verbsPerWindow: 60,
  // One of Hermitbox's sandbox units (control's `UNIT_DEFAULTS`: 512 MB and 250 ms of CPU). A
  // sandbox reserves as many units as its largest resource asks for, so this is one unit.
  cpuMillis: 250,
  memoryMb: 256,
  pidsLimit: 128,
}

/** The ceilings no variable can raise: a day after the last visit, a week in all. */
export const MAX_KEEP_S = DAY_S
export const MAX_AGE_S = 7 * DAY_S

/** The window `verbsPerWindow` counts in. */
export const VERB_WINDOW_MS = 10 * MINUTE_MS

/** How long a lease on an awake machine lasts unless its visitor renews it. */
export const LEASE_MS = 3 * MINUTE_MS

const NUMBER_VARS: Record<keyof Limits, string> = {
  running: 'LINUX_RUNNING',
  startsPerHour: 'LINUX_STARTS_PER_HOUR',
  startsPerDay: 'LINUX_STARTS_PER_DAY',
  snapshots: 'LINUX_SNAPSHOTS',
  idleS: 'LINUX_IDLE_S',
  awayS: 'LINUX_AWAY_S',
  keepS: 'LINUX_KEEP_S',
  maxAgeS: 'LINUX_MAX_AGE_S',
  verbsPerWindow: 'LINUX_VERBS',
  cpuMillis: 'LINUX_CPU_MILLIS',
  memoryMb: 'LINUX_MEMORY_MB',
  pidsLimit: 'LINUX_PIDS',
}

/** Reads the limits from the Worker's variables, keeping a default where one is absent or not a
 * positive whole number, and never letting the keep times pass their ceilings. */
export function readLimits(vars: Record<string, unknown>): Limits {
  const limits = { ...DEFAULT_LIMITS }
  for (const [key, name] of Object.entries(NUMBER_VARS)) {
    const value = Number(vars[name])
    if (Number.isInteger(value) && value > 0)
      limits[key as keyof Limits] = value
  }
  limits.keepS = Math.min(limits.keepS, MAX_KEEP_S)
  limits.maxAgeS = Math.min(limits.maxAgeS, MAX_AGE_S)
  return limits
}

/** One awake machine's lease: whose, and until when unless renewed. */
export type Lease = { box: string; session: string; expiresAt: number }

export type Ledger = {
  leases: Lease[]
  /** When each address started a first machine, within the last hour. */
  starts: Record<string, number[]>
  /** When anyone started a first machine, within the last day. */
  daily: number[]
  /** How long the latest wakes took, key to open terminal, newest last. */
  wakes?: number[]
}

/** How many recent wakes the first screen's wake time is the median of. */
export const WAKES_KEPT = 20

export type Refusal = 'full' | 'rate_limited' | 'busy_day'

export function emptyLedger(): Ledger {
  return { leases: [], starts: {}, daily: [] }
}

function prune(ledger: Ledger, now: number): Ledger {
  const starts: Record<string, number[]> = {}
  for (const [address, times] of Object.entries(ledger.starts)) {
    const recent = times.filter((at) => now - at < HOUR_MS)
    if (recent.length) starts[address] = recent
  }
  return {
    leases: ledger.leases.filter((lease) => lease.expiresAt > now),
    starts,
    daily: ledger.daily.filter((at) => now - at < DAY_MS),
    wakes: ledger.wakes ?? [],
  }
}

export type AdmitRequest = {
  box: string
  session: string
  address: string
  /** A visitor's first machine, which counts against the start limits. */
  fresh: boolean
  /** A lease this one takes the place of (a machine made under a pending lease): it is given
   * back first. */
  replaces?: string
}

/** Whether a machine may wake or be made: `undefined` when it may, else why not. A machine that
 * already holds a lease is admitted again (its visitor renews it). */
export function admit(
  ledger: Ledger,
  limits: Limits,
  request: AdmitRequest,
  now: number,
): Refusal | undefined {
  const current = prune(ledger, now)
  if (request.fresh) {
    if ((current.starts[request.address] ?? []).length >= limits.startsPerHour)
      return 'rate_limited'
    if (current.daily.length >= limits.startsPerDay) return 'busy_day'
  }
  const others = current.leases.filter(
    (lease) => lease.box !== request.box && lease.box !== request.replaces,
  )
  if (others.length >= limits.running) return 'full'
  return undefined
}

/** Records an admitted machine's lease, and the start when it was a first one. */
export function record(
  ledger: Ledger,
  request: AdmitRequest,
  now: number,
): Ledger {
  const current = prune(ledger, now)
  if (request.fresh) {
    current.starts[request.address] = [
      ...(current.starts[request.address] ?? []),
      now,
    ]
    current.daily = [...current.daily, now]
  }
  current.leases = [
    ...current.leases.filter(
      (held) => held.box !== request.box && held.box !== request.replaces,
    ),
    { box: request.box, session: request.session, expiresAt: now + LEASE_MS },
  ]
  return current
}

/** Gives back the leases of machines that went to sleep or away. */
export function release(ledger: Ledger, boxes: string[]): Ledger {
  return {
    ...ledger,
    leases: ledger.leases.filter((lease) => !boxes.includes(lease.box)),
  }
}

/** Extends the leases of a visitor's machines that are still awake. */
export function renew(ledger: Ledger, boxes: string[], now: number): Ledger {
  const current = prune(ledger, now)
  current.leases = current.leases.map((lease) =>
    boxes.includes(lease.box) ? { ...lease, expiresAt: now + LEASE_MS } : lease,
  )
  return current
}

/** Seconds until the first lease ends by itself, at least one: how long a refused wake waits at
 * most when nobody puts a machine to sleep sooner. */
export function retryAfterS(ledger: Ledger, now: number) {
  const ends = prune(ledger, now).leases.map((lease) => lease.expiresAt)
  const ms = ends.length ? Math.max(0, Math.min(...ends) - now) : 0
  return Math.max(1, Math.ceil(ms / SECOND_MS))
}

export function awake(ledger: Ledger, now: number) {
  return prune(ledger, now).leases.length
}

/** Notes one wake's time, keeping the latest `WAKES_KEPT`. */
export function noteWake(ledger: Ledger, ms: number): Ledger {
  return { ...ledger, wakes: [...(ledger.wakes ?? []), ms].slice(-WAKES_KEPT) }
}

/** The median of the latest wakes, or `undefined` before the first one. */
export function typicalWake(ledger: Ledger): number | undefined {
  const sorted = [...(ledger.wakes ?? [])].sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}
