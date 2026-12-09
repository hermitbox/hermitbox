// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one Durable Object every URL asks before it takes room on the host: it counts the URLs made
 * in the last hour (overall and from each address, kept by a digest of the address), the URLs
 * kept, and the sandboxes awake. An awake sandbox holds a lease that its URL renews on every call
 * and that ends by itself a little after Hermitbox's idle timer has put it to sleep, so a URL that
 * goes quiet gives its room back without telling anyone.
 *
 * Its arithmetic is `ledger.ts`'s. Not for the sandboxes themselves: each URL's `Visitor` (`visitor.ts`) makes and wakes them.
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env.ts'
import { digest, type Ledger, prune, refuseAwake, refuseUrl } from './ledger.ts'
import { type Limits, readLimits } from './limits.ts'

const LEDGER = 'ledger'

export class Gate extends DurableObject<Env> {
  readonly #limits: Limits

  constructor(state: DurableObjectState, env: Env) {
    super(state, env)
    this.#limits = readLimits(env as unknown as Record<string, unknown>)
  }

  async #read(now: number) {
    const stored = await this.ctx.storage.get<Ledger>(LEDGER)
    return prune(stored ?? { made: [], urls: {}, awake: {} }, this.#limits, now)
  }

  /** A new URL from `address` that ends at `until`: null when admitted, else why not. */
  async url(url: string, address: string, until: number) {
    const now = Date.now()
    const ledger = await this.#read(now)
    const key = await digest(address)
    const refused = refuseUrl(ledger, this.#limits, key)
    if (refused) return refused
    ledger.made.push({ at: now, address: key })
    ledger.urls[url] = until
    await this.ctx.storage.put(LEDGER, ledger)
    return null
  }

  /** The URL `url` is kept until `until`, or is gone (`until` 0). */
  async keep(url: string, until: number) {
    const ledger = await this.#read(Date.now())
    if (until > 0) ledger.urls[url] = until
    else delete ledger.urls[url]
    await this.ctx.storage.put(LEDGER, ledger)
  }

  /** Room for `sandbox` to be awake until `until` (made, when no id yet): null, or why not. A
   * `renew` keeps a sandbox that is awake already, whatever the count. */
  async awake(sandbox: string | undefined, until: number, renew = false) {
    const now = Date.now()
    const ledger = await this.#read(now)
    if (!renew) {
      const refused = refuseAwake(ledger, this.#limits, now, sandbox)
      if (refused) return refused
    }
    if (sandbox) ledger.awake[sandbox] = until
    await this.ctx.storage.put(LEDGER, ledger)
    return null
  }

  /** `sandbox` is asleep or gone: its room is free. */
  async asleep(sandbox: string) {
    const ledger = await this.#read(Date.now())
    delete ledger.awake[sandbox]
    await this.ctx.storage.put(LEDGER, ledger)
  }

  /** How many are awake and kept now, for the page. */
  async counts() {
    const ledger = await this.#read(Date.now())
    return {
      awake: Object.keys(ledger.awake).length,
      urls: Object.keys(ledger.urls).length,
    }
  }
}
