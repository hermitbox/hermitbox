// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one Durable Object every push goes through before it is built: how
 * many pushes one address made in the last hour, and how many everyone made
 * this calendar month. It stores a SHA-256 of the address, never the
 * address, and forgets each count once its window has passed. It counts
 * the visitors' copies each address makes an hour the same way.
 *
 * It is not for how many previews are alive: Hermitbox's own list of the
 * labelled sandboxes says that (`worker.ts`).
 */
import { DurableObject } from 'cloudflare:workers'
import { MINUTE_MS } from '../../../control/src/durations.ts'
import { ADDRESS_WINDOW_MS, type Limits } from './limits.ts'
import type { Place } from './visitor.ts'

/** How long a place is held for a copy that is starting. */
const STARTING_MS = 2 * MINUTE_MS

export type Admission = { ok: true } | { ok: false; reason: string }

async function digest(text: string) {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

/** The month a time falls in, as `2026-12`. */
const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7)

export class Gate extends DurableObject {
  /** Counts one push from `address` if both its hour and the month have
   * room, or says which is full. */
  async admit(
    address: string,
    limits: Limits,
    now = Date.now(),
  ): Promise<Admission> {
    const key = `address:${await digest(address)}`
    const month = `month:${monthOf(now)}`
    const times = ((await this.ctx.storage.get<number[]>(key)) ?? []).filter(
      (at) => at > now - ADDRESS_WINDOW_MS,
    )
    const used = (await this.ctx.storage.get<number>(month)) ?? 0
    if (used >= limits.monthly)
      return {
        ok: false,
        reason:
          'this demo has used its pushes for the month; run it on your own machine with Hermitbox',
      }
    if (times.length >= limits.perAddress)
      return {
        ok: false,
        reason: `${limits.perAddress} pushes an hour from one address; try again later`,
      }
    await this.ctx.storage.put({ [key]: [...times, now], [month]: used + 1 })
    await this.ctx.storage.setAlarm(now + ADDRESS_WINDOW_MS)
    return { ok: true }
  }

  /** Places being taken by copies still starting, by token: Hermitbox's
   * count of running copies doesn't have them yet. In memory, since a place
   * is held for seconds. */
  #starting = new Map<string, number>()

  /** Gives a copy a place to run, all requests in turn: `running` copies
   * Hermitbox counted plus those still starting must be under the cap, and
   * an `address` (none for a copy starting again, or our own checks) must
   * have room in its hour. The token is handed back to `placed`. */
  async place(
    address: string | undefined,
    running: number,
    limits: Limits,
    now = Date.now(),
  ): Promise<{ place: Place; token?: string }> {
    for (const [token, at] of this.#starting)
      if (at < now - STARTING_MS) this.#starting.delete(token)
    if (running + this.#starting.size >= limits.copies) return { place: 'full' }
    if (address) {
      const key = `copy:${await digest(address)}`
      const times = ((await this.ctx.storage.get<number[]>(key)) ?? []).filter(
        (at) => at > now - ADDRESS_WINDOW_MS,
      )
      if (times.length >= limits.copiesPerAddress) return { place: 'address' }
      await this.ctx.storage.put(key, [...times, now])
      await this.ctx.storage.setAlarm(now + ADDRESS_WINDOW_MS)
    }
    const token = crypto.randomUUID()
    this.#starting.set(token, now)
    return { place: 'ok', token }
  }

  /** Ends a place's hold once its copy or preview runs, or failed to. */
  async placed(token: string) {
    this.#starting.delete(token)
    this.#previews.delete(token)
  }

  /** Previews starting again, held like copies' places. */
  #previews = new Map<string, number>()

  /** Gives a stopped preview a place to start again: `running` previews
   * Hermitbox counted plus those still starting must be under
   * `limits.live`. */
  async placePreview(running: number, limits: Limits, now = Date.now()) {
    for (const [token, at] of this.#previews)
      if (at < now - STARTING_MS) this.#previews.delete(token)
    if (running + this.#previews.size >= limits.live) return undefined
    const token = crypto.randomUUID()
    this.#previews.set(token, now)
    return token
  }

  /** Forgets address counts whose hour has passed, and past months. */
  async alarm() {
    const now = Date.now()
    const keep = `month:${monthOf(now)}`
    for (const [key, value] of await this.ctx.storage.list()) {
      if (key.startsWith('month:') && key !== keep)
        await this.ctx.storage.delete(key)
      if (
        (key.startsWith('address:') || key.startsWith('copy:')) &&
        (value as number[]).every((at) => at <= now - ADDRESS_WINDOW_MS)
      )
        await this.ctx.storage.delete(key)
    }
  }
}
