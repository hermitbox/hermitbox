// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Gate's ledger as plain data and pure functions: what has ended, and why a new URL or a wake
 * is refused now. `gate.ts` keeps the ledger in its storage; this file decides from it.
 */
import { SECOND_MS } from '../../../control/src/durations.ts'
import type { Limits } from './limits.ts'

/** How long past the idle timer a lease is held: the host's sleep sweep runs a little late. */
export const LEASE_MARGIN_MS = 20 * SECOND_MS

export type Ledger = {
  /** When each URL was made, with its address's digest, in the counting window. */
  made: { at: number; address: string }[]
  /** Each kept URL's digest and when it ends. */
  urls: Record<string, number>
  /** Each awake sandbox's lease, until when. */
  awake: Record<string, number>
}

export async function digest(text: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  )
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Drops what has ended: made-records past the window, URLs and leases past their time. */
export function prune(ledger: Ledger, limits: Limits, now: number): Ledger {
  const live = (entries: Record<string, number>) =>
    Object.fromEntries(Object.entries(entries).filter(([, end]) => end > now))
  return {
    made: ledger.made.filter(({ at }) => at > now - limits.windowMs),
    urls: live(ledger.urls),
    awake: live(ledger.awake),
  }
}

/** Why a new URL is refused, or null. */
export function refuseUrl(
  ledger: Ledger,
  limits: Limits,
  address: string,
): string | null {
  if (
    ledger.made.filter((made) => made.address === address).length >=
    limits.perAddress
  )
    return `One address gets ${limits.perAddress} URLs an hour; try again later`
  if (ledger.made.length >= limits.hourly)
    return `The demo gives ${limits.hourly} URLs an hour and they are taken; try again later`
  if (Object.keys(ledger.urls).length >= limits.urls)
    return `The demo keeps ${limits.urls} URLs at once and they are taken; try again later`
  return null
}

/** Why waking `sandbox` (or making one, without an id) is refused now, or null. */
export function refuseAwake(
  ledger: Ledger,
  limits: Limits,
  now: number,
  sandbox?: string,
): string | null {
  const others = Object.keys(ledger.awake).filter((id) => id !== sandbox)
  if (others.length < limits.awake) return null
  const soonest = Math.min(...others.map((id) => ledger.awake[id] as number))
  const waitS = Math.max(1, Math.ceil((soonest - now) / SECOND_MS))
  return `The host has ${limits.awake} sandboxes awake for other visitors; one sleeps within ${waitS} s, so call again then`
}
