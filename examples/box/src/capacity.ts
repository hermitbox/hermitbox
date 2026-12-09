// SPDX-License-Identifier: Apache-2.0
/**
 * The one Durable Object every visitor's computer asks before it is made or woken for its owner:
 * it holds the ledger (`limits.ts`) in its storage, so the caps on computers awake and kept, and
 * the per-address limit on new ones, hold across every Worker instance. A computer `/admit`s
 * itself awake, `/rest`s when it goes to sleep and is `/forget`-ten when it is deleted; an entry
 * also ends by itself at the computer's own end, so one that dies without saying so can't hold a
 * place for longer than that.
 */

import { StatusCodes } from 'http-status-codes'
import {
  admit,
  counts,
  emptyLedger,
  forget,
  type Ledger,
  type Limits,
  readLimits,
  record,
  rest,
} from './limits.ts'
import type { Env, ObjectState } from './runtime.ts'

export type AdmitRequest = {
  computer: string
  address: string
  fresh: boolean
  endsAt: number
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
    const ledger = await this.#ledger()
    if (path === '/status')
      return Response.json(counts(ledger, this.#limits, now))
    const body = (await request.json()) as AdmitRequest
    if (path === '/admit') {
      const refusal = admit(ledger, this.#limits, body, now)
      if (refusal)
        return Response.json(
          {
            admitted: false,
            reason: refusal,
            ...counts(ledger, this.#limits, now),
          },
          { status: StatusCodes.TOO_MANY_REQUESTS },
        )
      await this.state.storage.put(
        LEDGER,
        record(
          ledger,
          this.#limits,
          { computer: body.computer, endsAt: body.endsAt },
          body,
          now,
        ),
      )
      return Response.json({ admitted: true })
    }
    if (path === '/rest') {
      await this.state.storage.put(
        LEDGER,
        rest(ledger, body.computer, body.endsAt),
      )
      return Response.json({ rested: true })
    }
    if (path === '/forget') {
      await this.state.storage.put(LEDGER, forget(ledger, body.computer))
      return Response.json({ forgotten: true })
    }
    return new Response(null, { status: StatusCodes.NOT_FOUND })
  }
}
