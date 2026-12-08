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
import { ADDRESS_WINDOW_MS, type Hold, type Limits, taken } from './limits.ts'
import type { Place } from './visitor.ts'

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

  /** Places held for copies and for previews starting again, by token.
   * A place is held until Hermitbox's own list shows its sandbox running,
   * or for `STARTING_MS`, so a start that just finished still counts. In
   * memory, since a place is held for seconds. */
  #copies = new Map<string, Hold>()
  #previews = new Map<string, Hold>()

  /** Gives a copy a place to run, all requests in turn: the `running`
   * copies Hermitbox lists plus the places held must be under the cap, and
   * an `address` (none for a copy starting again, or our own checks) must
   * have room in its hour. The token is handed back to `placed`, and goes
   * on the copy's labels, which `heldBy` lists for the running ones. */
  async place(
    address: string | undefined,
    running: string[],
    limits: Limits,
    heldBy: string[] = [],
    now = Date.now(),
  ): Promise<{ place: Place; token?: string }> {
    if (taken(this.#copies, running, now, undefined, heldBy) >= limits.copies)
      return { place: 'full' }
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
    this.#copies.set(token, { at: now })
    return { place: 'ok', token }
  }

  /** Gives a stopped preview a place to start again: the `running`
   * previews Hermitbox lists plus the places held must be under
   * `limits.live`. */
  async placePreview(
    running: string[],
    limits: Limits,
    freed?: string,
    now = Date.now(),
  ) {
    if (taken(this.#previews, running, now, freed) >= limits.live)
      return undefined
    const token = crypto.randomUUID()
    this.#previews.set(token, { at: now })
    return token
  }

  /** Records what a place went to: the sandbox that now runs in it, held
   * until Hermitbox lists it, or nothing when the start failed, which frees
   * the place. */
  async placed(token: string, sandbox?: string) {
    for (const holds of [this.#copies, this.#previews]) {
      const hold = holds.get(token)
      if (!hold) continue
      if (sandbox) hold.sandbox = sandbox
      else holds.delete(token)
    }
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
