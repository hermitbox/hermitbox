// SPDX-License-Identifier: Apache-2.0
/**
 * The one Durable Object every visitor and every new database goes through:
 * it caps how many visitors the demo admits in an hour and how many one
 * address may start, and how many databases are alive at once across every
 * visitor (`liveDatabases`), and it keeps each visitor's database names, at most
 * `limits.databasesPerVisitor`, until `limits.lifetimeMs` after the visitor's
 * last use.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import {
  LIVE_DATABASES_VAR,
  limits,
  liveDatabases,
  RENEW_STEP_MS,
} from './limits.ts'

export type Admission = { ok: true } | { ok: false; reason: string }

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** What a click or a fork is told when every database is taken. */
const FULL =
  'Every database is taken right now. Try again later, when one has ended.'

/** What a database object answers the gate (`database.ts`), named here so the two don't import
 * each other. */
type Kept = { keep(expiresAt: number): Promise<void> }

/** What the gate reads of the Worker's bindings (`env.ts` has them all). */
type GateEnv = {
  [LIVE_DATABASES_VAR]?: string
  DATABASE: DurableObjectNamespace
}

export class Gate extends DurableObject<GateEnv> {
  readonly #live: number
  /** Visitors whose renewal is waiting on their databases, kept from `#forget` until it ends. */
  readonly #renewing = new Map<string, number>()

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env)
    this.#live = liveDatabases(env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS visitor (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
    )
    // When the visitor last used their databases; a gate made before it was kept has none.
    const columns = ctx.storage.sql
      .exec("SELECT name FROM pragma_table_info('visitor')")
      .toArray()
      .map((row) => String(row.name))
    if (!columns.includes('used'))
      ctx.storage.sql.exec('ALTER TABLE visitor ADD COLUMN used INTEGER')
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS db (visitor TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (visitor, name))',
    )
  }

  #forget(now: number) {
    const sql = this.ctx.storage.sql
    // A visitor stays while the address window counts them and until their lifetime after their
    // last use has passed; their database names go with them.
    const counted = now - Math.max(HOUR_MS, limits.perAddressWindowMs)
    const lived = now - limits.lifetimeMs
    const renewing = JSON.stringify([...this.#renewing.keys()])
    sql.exec(
      'DELETE FROM visitor WHERE at < ? AND coalesce(used, at) < ? AND id NOT IN (SELECT value FROM json_each(?))',
      counted,
      lived,
      renewing,
    )
    sql.exec(
      'DELETE FROM db WHERE visitor NOT IN (SELECT id FROM visitor WHERE coalesce(used, at) >= ?) AND visitor NOT IN (SELECT value FROM json_each(?))',
      lived,
      renewing,
    )
  }

  /** Admits one new visitor from `address`, or says why not. */
  async admit(id: string, address: string, now: number): Promise<Admission> {
    // Hashed first: no await between counting and inserting, so two
    // admissions can't both see room for one.
    const who = await digest(address)
    const sql = this.ctx.storage.sql
    this.#forget(now)
    if (this.#full()) return { ok: false, reason: FULL }
    const all = sql
      .exec('SELECT count(*) AS n FROM visitor WHERE at >= ?', now - HOUR_MS)
      .one().n as number
    if (all >= limits.visitorsPerHour)
      return {
        ok: false,
        reason:
          'The demo has started all the databases it starts in an hour. Try again later.',
      }
    const mine = sql
      .exec(
        'SELECT count(*) AS n FROM visitor WHERE who = ? AND at >= ?',
        who,
        now - limits.perAddressWindowMs,
      )
      .one().n as number
    if (mine >= limits.perAddress)
      return {
        ok: false,
        reason:
          'You have started several databases this hour. Try again later.',
      }
    sql.exec(
      'INSERT INTO visitor (id, who, at, used) VALUES (?, ?, ?, ?)',
      id,
      who,
      now,
      now,
    )
    return { ok: true }
  }

  /** Records a use by the visitor, from the console or over the wire, and says when their
   * databases now end, or undefined for a visitor not admitted or gone. A use a step after the
   * last one moves every database the visitor holds to that end, so none ends before the rest. */
  async use(visitor: string, now: number): Promise<number | undefined> {
    this.#forget(now)
    const sql = this.ctx.storage.sql
    const row = sql
      .exec(
        'SELECT coalesce(used, at) AS used FROM visitor WHERE id = ?',
        visitor,
      )
      .toArray()[0]
    if (!row) return undefined
    const used = Number(row.used)
    if (used + limits.lifetimeMs <= now) return undefined
    if (now - used < RENEW_STEP_MS) return used + limits.lifetimeMs
    const end = now + limits.lifetimeMs
    const names = sql
      .exec('SELECT name FROM db WHERE visitor = ?', visitor)
      .toArray()
      .map((name) => String(name.name))
    // While the databases move, another request may clean up: this visitor is kept from it.
    this.#renewing.set(visitor, (this.#renewing.get(visitor) ?? 0) + 1)
    try {
      await Promise.all(
        names.map((name) => {
          const id = this.env.DATABASE.idFromName(`${visitor}/${name}`)
          return (this.env.DATABASE.get(id) as unknown as Kept).keep(end)
        }),
      )
    } finally {
      const left = (this.#renewing.get(visitor) ?? 1) - 1
      if (left > 0) this.#renewing.set(visitor, left)
      else this.#renewing.delete(visitor)
    }
    // Recorded only once every database holds the new end: a renewal that failed is tried
    // again by the next use instead of being skipped for a step. Renewals that overlap can
    // finish out of order, so the later use is the one kept.
    const kept = sql
      .exec(
        'UPDATE visitor SET used = max(coalesce(used, at), ?) WHERE id = ? RETURNING used',
        now,
        visitor,
      )
      .toArray()[0]
    return kept ? Number(kept.used) + limits.lifetimeMs : undefined
  }

  /** The visitor's databases, oldest first. */
  async databases(visitor: string, now: number): Promise<string[]> {
    this.#forget(now)
    return this.ctx.storage.sql
      .exec('SELECT name FROM db WHERE visitor = ? ORDER BY at', visitor)
      .toArray()
      .map((row) => String(row.name))
  }

  /** Whether as many databases are alive as the demo keeps at once. */
  #full() {
    const live = this.ctx.storage.sql.exec('SELECT count(*) AS n FROM db').one()
      .n as number
    return live >= this.#live
  }

  /** Records a new database name for the visitor, or says why not. */
  async claim(visitor: string, name: string, now: number): Promise<Admission> {
    const held = await this.databases(visitor, now)
    if (this.#full()) return { ok: false, reason: FULL }
    if (held.includes(name))
      return {
        ok: false,
        reason: `There is already a database called ${name}.`,
      }
    if (held.length >= limits.databasesPerVisitor)
      return {
        ok: false,
        reason: `A visitor holds at most ${limits.databasesPerVisitor} databases.`,
      }
    this.ctx.storage.sql.exec(
      'INSERT INTO db VALUES (?, ?, ?)',
      visitor,
      name,
      now,
    )
    return { ok: true }
  }

  /** Gives a name back, when making its database failed. */
  async release(visitor: string, name: string): Promise<void> {
    this.ctx.storage.sql.exec(
      'DELETE FROM db WHERE visitor = ? AND name = ?',
      visitor,
      name,
    )
  }
}
