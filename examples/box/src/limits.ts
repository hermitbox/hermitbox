// SPDX-License-Identifier: Apache-2.0
/**
 * The box demo's limits, as plain data and pure functions: how many computers may be awake at
 * once (visitors at their terminal), how many the demo keeps in all, how often one address may get
 * a new one, how long one is kept, and how big each is. The values come from the Worker's
 * variables; the defaults here are small and harmless. Holding the ledger is `capacity.ts`'s job.
 *
 * Not for what a computer does while it is kept: that is `computer.ts`.
 */

import {
  DAY_S,
  HOUR_MS,
  MINUTE_S,
  SECOND_MS,
} from '../../../control/src/durations.ts'

export { DAY_S, HOUR_MS, MINUTE_S, SECOND_MS }

export type Limits = {
  /** Computers awake at once with someone at their terminal, every visitor together. */
  awake: number
  /** Computers the demo keeps at once, awake or asleep. */
  kept: number
  /** New computers one address may get in `windowMs`. */
  startsPerWindow: number
  windowMs: number
  /** Seconds a computer is kept after its last visit. */
  keepS: number
  /** Seconds a computer is kept after it was made, however much it is used. */
  maxAgeS: number
  /** Seconds after its last page closes before a computer is put to sleep. */
  leaveS: number
  /** Seconds without activity before Hermitbox puts an awake computer to sleep by itself: a tab
   * left open, or a served URL nobody opens any more. */
  idleS: number
  /** Ports one computer may serve at their own URL. */
  ports: number
  memoryMb: number
  cpuMillis: number
  pidsLimit: number
}

export const DEFAULT_LIMITS: Limits = {
  awake: 4,
  kept: 40,
  startsPerWindow: 3,
  windowMs: HOUR_MS,
  keepS: DAY_S,
  maxAgeS: 7 * DAY_S,
  leaveS: MINUTE_S,
  idleS: 15 * MINUTE_S,
  ports: 3,
  // One of Hermitbox's sandbox units on the server preset: a sandbox reserves as many units as
  // its largest resource asks for, so 256 MB and 250 ms of CPU is one unit on a host whose unit
  // is 256 MiB or more.
  memoryMb: 256,
  cpuMillis: 250,
  pidsLimit: 256,
}

/** The ceilings no variable can raise: a week in all, a day after the last visit. */
export const MAX_AGE_S = 7 * DAY_S
export const MAX_KEEP_S = DAY_S

const NUMBER_VARS: Record<keyof Limits, string> = {
  awake: 'BOX_AWAKE',
  kept: 'BOX_KEPT',
  startsPerWindow: 'BOX_PER_HOUR',
  windowMs: 'BOX_WINDOW_MS',
  keepS: 'BOX_KEEP_S',
  maxAgeS: 'BOX_MAX_AGE_S',
  leaveS: 'BOX_LEAVE_S',
  idleS: 'BOX_IDLE_S',
  ports: 'BOX_PORTS',
  memoryMb: 'BOX_MEMORY_MB',
  cpuMillis: 'BOX_CPU_MILLIS',
  pidsLimit: 'BOX_PIDS',
}

/** Reads the limits from the Worker's variables, keeping a default where one is absent or not a
 * positive whole number, and never letting a computer outlive the ceilings. */
export function readLimits(vars: Record<string, unknown>): Limits {
  const limits = { ...DEFAULT_LIMITS }
  for (const [key, name] of Object.entries(NUMBER_VARS)) {
    const value = Number(vars[name])
    if (Number.isInteger(value) && value > 0)
      limits[key as keyof Limits] = value
  }
  limits.maxAgeS = Math.min(limits.maxAgeS, MAX_AGE_S)
  limits.keepS = Math.min(limits.keepS, MAX_KEEP_S, limits.maxAgeS)
  return limits
}

/** A computer the demo keeps: when it goes by itself, and whether someone is at it now. */
export type Held = { computer: string; endsAt: number; awake: boolean }

export type Ledger = {
  held: Held[]
  /** New-computer times per address, newest last. */
  starts: Record<string, number[]>
}

export type Refusal = 'awake_full' | 'kept_full' | 'rate_limited'

export function emptyLedger(): Ledger {
  return { held: [], starts: {} }
}

/** Drops computers past their end and starts older than the window. */
export function prune(ledger: Ledger, limits: Limits, now: number): Ledger {
  const starts: Record<string, number[]> = {}
  for (const [address, times] of Object.entries(ledger.starts)) {
    const recent = times.filter((at) => now - at < limits.windowMs)
    if (recent.length) starts[address] = recent
  }
  return { held: ledger.held.filter((held) => held.endsAt > now), starts }
}

/** Whether a computer may be made (`fresh`) or woken for its owner. A computer already awake is
 * always admitted again, so a second tab never counts twice. */
export function admit(
  ledger: Ledger,
  limits: Limits,
  request: { computer: string; address: string; fresh: boolean },
  now: number,
): Refusal | undefined {
  const current = prune(ledger, limits, now)
  const mine = current.held.find((held) => held.computer === request.computer)
  if (mine?.awake) return undefined
  if (request.fresh) {
    if (
      (current.starts[request.address] ?? []).length >= limits.startsPerWindow
    )
      return 'rate_limited'
    if (!mine && current.held.length >= limits.kept) return 'kept_full'
  }
  if (current.held.filter((held) => held.awake).length >= limits.awake)
    return 'awake_full'
  return undefined
}

/** Records an admitted computer as awake, with its end, and the start when it is new. */
export function record(
  ledger: Ledger,
  limits: Limits,
  held: Omit<Held, 'awake'>,
  start: { address: string; fresh: boolean },
  now: number,
): Ledger {
  const current = prune(ledger, limits, now)
  if (start.fresh)
    current.starts[start.address] = [
      ...(current.starts[start.address] ?? []),
      now,
    ]
  current.held = [
    ...current.held.filter((kept) => kept.computer !== held.computer),
    { ...held, awake: true },
  ]
  return current
}

/** Marks a computer asleep, keeping it counted until its end. */
export function rest(ledger: Ledger, computer: string, endsAt: number): Ledger {
  return {
    ...ledger,
    held: ledger.held.map((held) =>
      held.computer === computer ? { ...held, awake: false, endsAt } : held,
    ),
  }
}

/** Forgets a deleted computer. */
export function forget(ledger: Ledger, computer: string): Ledger {
  return {
    ...ledger,
    held: ledger.held.filter((held) => held.computer !== computer),
  }
}

/** The counts the page shows a refused visitor. */
export function counts(ledger: Ledger, limits: Limits, now: number) {
  const current = prune(ledger, limits, now)
  return {
    awake: current.held.filter((held) => held.awake).length,
    kept: current.held.length,
    awakeCap: limits.awake,
    keptCap: limits.kept,
  }
}
