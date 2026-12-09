// SPDX-License-Identifier: Apache-2.0
/**
 * The one Durable Object every visitor's session asks before a machine wakes or is made: it holds
 * the ledger of leases and starts (`limits.ts`) in its storage, so the cap on awake machines and
 * the start limits hold across every Worker instance. A session asks `/admit` for a lease,
 * `/renew`s the leases of its awake machines while they stay awake, and `/release`s them when they
 * sleep or go. A lease the session stops renewing ends by itself after `LEASE_MS`. Each wake's time
 * is noted at `/woke`, and `/status` gives their median for the first screen.
 *
 * Not for anything about one visitor's machines: that is `session.ts`.
 */

import { StatusCodes } from 'http-status-codes'
import {
  type AdmitRequest,
  admit,
  awake,
  emptyLedger,
  type Ledger,
  type Limits,
  noteWake,
  readLimits,
  record,
  release,
  renew,
  retryAfterS,
  typicalWake,
} from './limits.ts'
import type { Env, ObjectState } from './runtime.ts'

const LEDGER = 'ledger'

export class Capacity {
  readonly #limits: Limits
  constructor(
    private state: ObjectState,
    env: Env,
  ) {
    this.#limits = readLimits(env)
  }

  async #ledger() {
    return (await this.state.storage.get<Ledger>(LEDGER)) ?? emptyLedger()
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    const now = Date.now()
    if (path === '/admit') {
      const body = (await request.json()) as AdmitRequest
      const ledger = await this.#ledger()
      const refusal = admit(ledger, this.#limits, body, now)
      if (refusal) {
        const waitS = refusal === 'full' ? retryAfterS(ledger, now) : undefined
        return Response.json(
          {
            admitted: false,
            reason: refusal,
            capacity: this.#limits.running,
            ...(waitS === undefined ? {} : { retryAfterS: waitS }),
          },
          {
            status: StatusCodes.TOO_MANY_REQUESTS,
            headers:
              waitS === undefined ? {} : { 'retry-after': String(waitS) },
          },
        )
      }
      await this.state.storage.put(LEDGER, record(ledger, body, now))
      return Response.json({ admitted: true })
    }
    if (path === '/renew' || path === '/release') {
      const { boxes } = (await request.json()) as { boxes: string[] }
      const ledger = await this.#ledger()
      await this.state.storage.put(
        LEDGER,
        path === '/renew' ? renew(ledger, boxes, now) : release(ledger, boxes),
      )
      return Response.json({ ok: true })
    }
    if (path === '/woke') {
      const { ms } = (await request.json()) as { ms: number }
      if (Number.isFinite(ms) && ms > 0)
        await this.state.storage.put(LEDGER, noteWake(await this.#ledger(), ms))
      return Response.json({ ok: true })
    }
    if (path === '/status') {
      const ledger = await this.#ledger()
      return Response.json({
        awake: awake(ledger, now),
        capacity: this.#limits.running,
        wakeMs: typicalWake(ledger) ?? null,
      })
    }
    return new Response(null, { status: StatusCodes.NOT_FOUND })
  }
}
