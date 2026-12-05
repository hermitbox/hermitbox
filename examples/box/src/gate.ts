/**
 * The one Durable Object every new machine goes through: it caps how many
 * machines are alive at once and how many one address may make.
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
      'CREATE TABLE IF NOT EXISTS made (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
    )
  }

  /** Admits one new machine for `address`, or says why not. */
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
    if (made >= limits.boxesPerHour) {
      return {
        ok: false,
        reason:
          'The demo has made all the boxes it makes in an hour. Try again later.',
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
          'You have made several boxes in the last hour. Try again later.',
      }
    }
    sql.exec('INSERT INTO made VALUES (?, ?, ?)', id, who, now)
    return { ok: true }
  }
}
