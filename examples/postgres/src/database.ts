// SPDX-License-Identifier: Apache-2.0
/** The demo's database: the shared Postgres object (`integrations/postgres/worker/database.ts`)
 * with the demo's limits. Each is made with the visitor's expiry, which each statement moves to a
 * lifetime after it, and deletes itself when that passes. */
import {
  type Policy,
  PostgresDatabase,
} from '../../../integrations/postgres/worker/database.ts'
import { INITIAL_MEMORY, limits } from './limits.ts'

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
    keptAfterUseMs: limits.lifetimeMs,
  }
}
