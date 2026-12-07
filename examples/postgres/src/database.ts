// SPDX-License-Identifier: Apache-2.0
/** The demo's database: the shared Postgres object (`integrations/postgres/worker/database.ts`)
 * with the demo's limits. Each is made with the visitor's expiry and deletes itself when that passes;
 * a statement, in the console or over the wire, tells the gate the visitor used it, and the gate
 * moves every database the visitor holds (`Gate.use`). */
import {
  type Policy,
  PostgresDatabase,
} from '../../../integrations/postgres/worker/database.ts'
import type { Gate } from './gate.ts'
import { INITIAL_MEMORY, limits, RENEW_STEP_MS } from './limits.ts'

export type {
  Answer,
  Result,
  Start,
} from '../../../integrations/postgres/worker/database.ts'

export class Database extends PostgresDatabase {
  protected readonly policy: Policy = {
    idleMs: limits.idleMs,
    storedBytes: limits.storedBytes,
    statementBytes: limits.statementBytes,
    wireFrameBytes: limits.wireFrameBytes,
    rowsShown: limits.rowsShown,
    initialMemory: INITIAL_MEMORY,
  }

  /** When this object last told the gate it was used: at most once a step. */
  #told = 0

  /** Records whose database this is, so use over the wire can renew them. */
  async own(visitor: string): Promise<void> {
    await this.ctx.storage.put('owner', visitor)
  }

  protected async used(): Promise<void> {
    const now = Date.now()
    if (now - this.#told < RENEW_STEP_MS) return
    const owner = await this.ctx.storage.get<string>('owner')
    if (!owner) return
    const env = this.env as { GATE: DurableObjectNamespace<Gate> }
    // A renewal that fails leaves the expiry as it was and the next statement tries again;
    // the statement still ran.
    const renewed = await env.GATE.get(env.GATE.idFromName('gate'))
      .use(owner, now)
      .then(
        () => true,
        () => false,
      )
    if (renewed) this.#told = now
  }
}
