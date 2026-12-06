// SPDX-License-Identifier: Apache-2.0
/**
 * The one Durable Object every visitor and every new database goes through:
 * it caps how many visitors the demo admits in an hour and how many one
 * address may start, and it keeps each visitor's database names, at most
 * `limits.databasesPerVisitor`, until their lifetime ends.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { limits } from './limits.ts'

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

export class Gate extends DurableObject<object> {
  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS visitor (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
    )
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS db (visitor TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (visitor, name))',
    )
  }

  #forget(now: number) {
    const sql = this.ctx.storage.sql
    const keep = Math.max(HOUR_MS, limits.perAddressWindowMs, limits.lifetimeMs)
    sql.exec('DELETE FROM visitor WHERE at < ?', now - keep)
    sql.exec(
      'DELETE FROM db WHERE visitor NOT IN (SELECT id FROM visitor WHERE at >= ?)',
      now - limits.lifetimeMs,
    )
  }

  /** Admits one new visitor from `address`, or says why not. */
  async admit(id: string, address: string, now: number): Promise<Admission> {
    // Hashed first: no await between counting and inserting, so two
    // admissions can't both see room for one.
    const who = await digest(address)
    const sql = this.ctx.storage.sql
    this.#forget(now)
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
    sql.exec('INSERT INTO visitor VALUES (?, ?, ?)', id, who, now)
    return { ok: true }
  }

  /** When the visitor's lifetime ends, or undefined for a visitor not admitted or gone. */
  async expiry(visitor: string, now: number): Promise<number | undefined> {
    this.#forget(now)
    const row = this.ctx.storage.sql
      .exec('SELECT at FROM visitor WHERE id = ?', visitor)
      .toArray()[0]
    if (!row) return undefined
    const end = Number(row.at) + limits.lifetimeMs
    return end > now ? end : undefined
  }

  /** The visitor's databases, oldest first. */
  async databases(visitor: string, now: number): Promise<string[]> {
    this.#forget(now)
    return this.ctx.storage.sql
      .exec('SELECT name FROM db WHERE visitor = ? ORDER BY at', visitor)
      .toArray()
      .map((row) => String(row.name))
  }

  /** Records a new database name for the visitor, or says why not. */
  async claim(visitor: string, name: string, now: number): Promise<Admission> {
    const held = await this.databases(visitor, now)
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
