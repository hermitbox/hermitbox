/**
 * The one Durable Object every new agent and every answer goes through: it
 * caps how many agents the demo makes in an hour, how many one address may
 * make, and how many model calls the whole demo makes in a day.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { limits } from './limits.ts'

export type Admission = { ok: true } | { ok: false; reason: string }
export type Reservation =
  | { ok: true; id: number }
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

export class Gate extends DurableObject<object> {
  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS made (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
    )
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS steps (at INTEGER NOT NULL, n INTEGER NOT NULL)',
    )
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS spent (at INTEGER NOT NULL, tokens INTEGER NOT NULL)',
    )
  }

  /** Admits one new agent for `address`, or says why not. */
  async admit(id: string, address: string, now: number): Promise<Admission> {
    // Hashed first: no await between counting and inserting, so two
    // admissions can't both see room for one.
    const who = await digest(address)
    const sql = this.ctx.storage.sql
    const keep = Math.max(HOUR_MS, limits.perAddressWindowMs)
    sql.exec('DELETE FROM made WHERE at < ?', now - keep)
    const made = sql
      .exec('SELECT count(*) AS n FROM made WHERE at >= ?', now - HOUR_MS)
      .one().n as number
    if (made >= limits.agentsPerHour) {
      return {
        ok: false,
        reason:
          'The demo has made all the agents it makes in an hour. Try again later.',
      }
    }
    const mine = sql
      .exec(
        'SELECT count(*) AS n FROM made WHERE who = ? AND at >= ?',
        who,
        now - limits.perAddressWindowMs,
      )
      .one().n as number
    if (mine >= limits.perAddress) {
      return {
        ok: false,
        reason:
          'You have made several agents in the last hour. Try again later.',
      }
    }
    sql.exec('INSERT INTO made VALUES (?, ?, ?)', id, who, now)
    return { ok: true }
  }

  /** Gives back an admission that made no agent (a refused fork). */
  release(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM made WHERE id = ?', id)
  }

  /** Whether the gate made agent `id` and it hasn't reached its lifetime. */
  known(id: string, now: number): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          'SELECT 1 FROM made WHERE id = ? AND at > ?',
          id,
          now - limits.lifetimeMs,
        )
        .toArray().length > 0
    )
  }

  /** Reserves `n` model calls for one answer, or says why not. */
  reserve(n: number, now: number): Reservation {
    const sql = this.ctx.storage.sql
    sql.exec('DELETE FROM steps WHERE at < ?', now - limits.stepWindowMs)
    sql.exec('DELETE FROM spent WHERE at < ?', now - limits.stepWindowMs)
    const used = sql.exec('SELECT coalesce(sum(n), 0) AS n FROM steps').one()
      .n as number
    const tokens = sql
      .exec('SELECT coalesce(sum(tokens), 0) AS n FROM spent')
      .one().n as number
    if (used + n > limits.stepsPerDay || tokens >= limits.tokensPerDay) {
      return {
        ok: false,
        reason:
          'The demo has used all the model calls it makes in a day. Try again tomorrow.',
      }
    }
    const id = sql
      .exec('INSERT INTO steps VALUES (?, ?) RETURNING rowid AS id', now, n)
      .one().id as number
    return { ok: true, id }
  }

  /**
   * Settles reservation `id` once its answer is done: gives back the calls
   * it didn't use and counts the tokens it spent, both on the reservation's
   * own time, so they leave the window when the reservation does.
   */
  settle(id: number, unused: number, tokens: number): void {
    const sql = this.ctx.storage.sql
    if (unused > 0)
      sql.exec('UPDATE steps SET n = max(0, n - ?) WHERE rowid = ?', unused, id)
    if (tokens > 0)
      sql.exec(
        'INSERT INTO spent SELECT at, ? FROM steps WHERE rowid = ?',
        tokens,
        id,
      )
  }
}
