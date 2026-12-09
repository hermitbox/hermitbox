// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one Durable Object every new database and fork goes through: it caps
 * how many databases the demo makes in an hour, how many one address may
 * make, and how many are alive at once, across every visitor and from one
 * address (`bounds`). A database is alive here from when it is made until it
 * says it is gone (`gone`), or at the latest until its maximum age.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 *
 * Not for the awake count: how many sandboxes are awake is Hermitbox's to say
 * (sandbox.ts asks it).
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { type Bounds, bounds, limits, type VARS } from './limits.ts'

/** An admitted database is deleted at `maxAt` at the latest: its maximum age from now. */
export type Admission =
  | { ok: true; maxAt: number }
  | { ok: false; reason: string }

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** What a click is told when every database is taken. */
const FULL =
  'Every database the demo keeps is taken right now. Try again later, when one has ended.'
/** What a click is told when its address holds its share. */
const ADDRESS =
  'This address holds as many databases as it may. Use one of them, delete one, or try again when one has ended.'

/** What the gate reads of the Worker's bindings (`env.ts` has them all). */
type GateEnv = { [Name in (typeof VARS)[keyof typeof VARS]]?: string }

export class Gate extends DurableObject<GateEnv> {
  readonly #bounds: Bounds

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env)
    this.#bounds = bounds(env)
    for (const table of [
      'made (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
      'live (id TEXT PRIMARY KEY, who TEXT NOT NULL, until INTEGER NOT NULL)',
    ])
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${table}`)
  }

  /** Admits one new database for `address`, or says why not. */
  async admit(id: string, address: string, now: number): Promise<Admission> {
    // Hashed first: no await between counting and inserting, so two
    // admissions can't both see room for one.
    const who = await digest(address)
    const sql = this.ctx.storage.sql
    const keep = Math.max(HOUR_MS, limits.perAddressWindowMs)
    sql.exec('DELETE FROM made WHERE at < ?', now - keep)
    sql.exec('DELETE FROM live WHERE until <= ?', now)
    const count = (query: string, ...args: unknown[]) =>
      sql.exec(query, ...args).one().n as number
    if (count('SELECT count(*) AS n FROM live') >= this.#bounds.live)
      return { ok: false, reason: FULL }
    if (
      count('SELECT count(*) AS n FROM live WHERE who = ?', who) >=
      this.#bounds.address
    )
      return { ok: false, reason: ADDRESS }
    if (
      count('SELECT count(*) AS n FROM made WHERE at >= ?', now - HOUR_MS) >=
      limits.perHour
    )
      return {
        ok: false,
        reason:
          'The demo has made all the databases it makes in an hour. Try again later.',
      }
    if (
      count(
        'SELECT count(*) AS n FROM made WHERE who = ? AND at >= ?',
        who,
        now - limits.perAddressWindowMs,
      ) >= limits.perAddress
    )
      return {
        ok: false,
        reason:
          'You have made several databases in the last hour. Try again later.',
      }
    sql.exec('INSERT INTO made VALUES (?, ?, ?)', id, who, now)
    const maxAt = now + this.#bounds.maxAgeMs
    sql.exec('INSERT INTO live VALUES (?, ?, ?)', id, who, maxAt)
    return { ok: true, maxAt }
  }

  /** Gives back an admission that made no database. */
  release(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM made WHERE id = ?', id)
    this.ctx.storage.sql.exec('DELETE FROM live WHERE id = ?', id)
  }

  /** Database `id` has been deleted: it no longer counts as alive. */
  gone(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM live WHERE id = ?', id)
  }

  /** Whether the gate made database `id`, it hasn't said it is gone, and it
   * is younger than its maximum age. */
  known(id: string, now: number): boolean {
    return (
      this.ctx.storage.sql
        .exec('SELECT 1 FROM live WHERE id = ? AND until > ?', id, now)
        .toArray().length > 0
    )
  }
}
