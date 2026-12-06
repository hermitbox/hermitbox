// SPDX-License-Identifier: Apache-2.0
/**
 * The playground's limits, as plain data and pure functions: how many sandboxes may run at once
 * across every visitor, how many one visitor may hold, how often one address may start a session,
 * and how big and how long each sandbox is. The values come from the Worker's variables; the
 * defaults here are small and harmless. Holding and persisting the leases is `capacity.ts`'s job.
 */

/** Units of time, written once for this example. */
export const SECOND_MS = 1000
export const MINUTE_S = 60

export type Limits = {
  /** Sandboxes running at once, every visitor together. */
  concurrent: number
  /** Sandboxes one visitor holds at once: the original and its fork. */
  perSession: number
  /** Sessions one address may start in `windowMs`. */
  startsPerWindow: number
  /** Throwaway runs (the Run button) one address may make in `windowMs`. */
  runsPerWindow: number
  windowMs: number
  /** How long a session and its sandboxes live, in seconds. */
  lifetimeS: number
  /** How long a session's sandboxes outlive its last open page, in seconds: a closed tab gives
   * its lease back this long after, not at the end of the lifetime. */
  abandonS: number
  cpuMillis: number
  memoryMb: number
  pidsLimit: number
}

export const DEFAULT_LIMITS: Limits = {
  concurrent: 4,
  perSession: 2,
  startsPerWindow: 3,
  runsPerWindow: 10,
  windowMs: 60 * MINUTE_S * SECOND_MS,
  lifetimeS: 15 * MINUTE_S,
  abandonS: 3 * MINUTE_S,
  // One of Hermitbox's sandbox units (control's `UNIT_DEFAULTS`: 512 MB and 250 ms of CPU). A
  // sandbox reserves as many units as its largest resource asks for, so 250 ms with 256 MB is one
  // unit, and twice the CPU would reserve twice the host's memory.
  cpuMillis: 250,
  memoryMb: 256,
  pidsLimit: 128,
}

/** The ceiling no variable can raise: a sandbox lives at most fifteen minutes. */
export const MAX_LIFETIME_S = 15 * MINUTE_S

const NUMBER_VARS: Record<keyof Limits, string> = {
  concurrent: 'PLAY_CONCURRENT',
  perSession: 'PLAY_PER_SESSION',
  startsPerWindow: 'PLAY_STARTS_PER_HOUR',
  runsPerWindow: 'PLAY_RUNS_PER_HOUR',
  windowMs: 'PLAY_WINDOW_MS',
  lifetimeS: 'PLAY_LIFETIME_S',
  abandonS: 'PLAY_ABANDON_S',
  cpuMillis: 'PLAY_CPU_MILLIS',
  memoryMb: 'PLAY_MEMORY_MB',
  pidsLimit: 'PLAY_PIDS',
}

/** Reads the limits from the Worker's variables, keeping a default where one is absent or not a
 * positive whole number, and never letting a lifetime pass `MAX_LIFETIME_S`. */
export function readLimits(vars: Record<string, unknown>): Limits {
  const limits = { ...DEFAULT_LIMITS }
  for (const [key, name] of Object.entries(NUMBER_VARS)) {
    const value = Number(vars[name])
    if (Number.isInteger(value) && value > 0)
      limits[key as keyof Limits] = value
  }
  limits.lifetimeS = Math.min(limits.lifetimeS, MAX_LIFETIME_S)
  return limits
}

export type Lease = { box: string; session: string; expiresAt: number }

export type Ledger = {
  leases: Lease[]
  /** Start times per address, newest last. */
  starts: Record<string, number[]>
}

export type Refusal = 'full' | 'session_full' | 'rate_limited'

export function emptyLedger(): Ledger {
  return { leases: [], starts: {} }
}

/** Drops leases past their expiry and starts older than the window. */
export function prune(ledger: Ledger, limits: Limits, now: number): Ledger {
  const starts: Record<string, number[]> = {}
  for (const [address, times] of Object.entries(ledger.starts)) {
    const recent = times.filter((at) => now - at < limits.windowMs)
    if (recent.length) starts[address] = recent
  }
  return {
    leases: ledger.leases.filter((lease) => lease.expiresAt > now),
    starts,
  }
}

/** What a fresh sandbox counts against: a session's start, or a Run button's throwaway run. */
export type Kind = 'session' | 'run'

/** The ledger's key for an address's starts of one kind, and that kind's allowance. */
function allowance(limits: Limits, address: string, kind: Kind = 'session') {
  return kind === 'run'
    ? { key: `run:${address}`, allowed: limits.runsPerWindow }
    : { key: address, allowed: limits.startsPerWindow }
}

/** Whether a new sandbox may be made. A first sandbox (`fresh`) also counts against the
 * address's starts; a fork counts only against the global and the session's caps. */
export function admit(
  ledger: Ledger,
  limits: Limits,
  request: { session: string; address: string; fresh: boolean; kind?: Kind },
  now: number,
): Refusal | undefined {
  const current = prune(ledger, limits, now)
  const { key, allowed } = allowance(limits, request.address, request.kind)
  const starts = current.starts[key] ?? []
  if (request.fresh && starts.length >= allowed) return 'rate_limited'
  const mine = current.leases.filter(
    (lease) => lease.session === request.session,
  )
  if (mine.length >= limits.perSession) return 'session_full'
  if (current.leases.length >= limits.concurrent) return 'full'
  return undefined
}

/** Records an admitted sandbox, and the start when it was a first one. */
export function record(
  ledger: Ledger,
  limits: Limits,
  lease: Lease,
  start: { address: string; fresh: boolean; kind?: Kind },
  now: number,
): Ledger {
  const current = prune(ledger, limits, now)
  const { key } = allowance(limits, start.address, start.kind)
  if (start.fresh) current.starts[key] = [...(current.starts[key] ?? []), now]
  current.leases = [
    ...current.leases.filter((held) => held.box !== lease.box),
    lease,
  ]
  return current
}

/** Milliseconds until the first lease ends by itself: the longest a refused visitor waits for a
 * slot when nobody deletes a sandbox sooner. Zero when nothing is leased. */
export function nextFreeMs(ledger: Ledger, limits: Limits, now: number) {
  const ends = prune(ledger, limits, now).leases.map((lease) => lease.expiresAt)
  return ends.length ? Math.max(0, Math.min(...ends) - now) : 0
}

export function release(ledger: Ledger, box: string): Ledger {
  return {
    ...ledger,
    leases: ledger.leases.filter((lease) => lease.box !== box),
  }
}
