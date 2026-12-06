// SPDX-License-Identifier: Apache-2.0
/**
 * The one Durable Object every session asks before it makes a sandbox: it holds the ledger of
 * leases and starts (`limits.ts`) in its storage, so the global cap and the per-address rate limit
 * hold across every Worker instance. A session asks `/admit` for a lease, and `/release`s it when
 * its sandbox is deleted; a lease also ends by itself at the session's expiry, so a session that
 * dies without releasing can't hold capacity for longer than that.
 */

import { StatusCodes } from 'http-status-codes'
import {
  admit,
  emptyLedger,
  type Kind,
  type Ledger,
  type Limits,
  nextFreeMs,
  readLimits,
  record,
  release,
  SECOND_MS,
} from './limits.ts'
import type { Env, ObjectState } from './runtime.ts'

export type AdmitRequest = {
  lease: string
  session: string
  address: string
  fresh: boolean
  kind?: Kind
  expiresAt: number
}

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
        // A full playground says how long until a slot frees by itself.
        const waitS =
          refusal === 'full'
            ? Math.ceil(nextFreeMs(ledger, this.#limits, now) / SECOND_MS)
            : undefined
        return Response.json(
          {
            admitted: false,
            reason: refusal,
            ...(waitS === undefined
              ? {}
              : { retryAfterS: waitS, capacity: this.#limits.concurrent }),
          },
          {
            status: StatusCodes.TOO_MANY_REQUESTS,
            headers:
              waitS === undefined ? {} : { 'retry-after': String(waitS) },
          },
        )
      }
      await this.state.storage.put(
        LEDGER,
        record(
          ledger,
          this.#limits,
          {
            box: body.lease,
            session: body.session,
            expiresAt: body.expiresAt,
          },
          body,
          now,
        ),
      )
      return Response.json({ admitted: true })
    }
    if (path === '/release') {
      const { lease } = (await request.json()) as { lease: string }
      await this.state.storage.put(LEDGER, release(await this.#ledger(), lease))
      return Response.json({ released: true })
    }
    if (path === '/status') {
      const ledger = await this.#ledger()
      return Response.json({
        running: ledger.leases.filter((lease) => lease.expiresAt > now).length,
        capacity: this.#limits.concurrent,
      })
    }
    return new Response(null, { status: StatusCodes.NOT_FOUND })
  }
}
