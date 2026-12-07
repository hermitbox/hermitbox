/**
 * The one Durable Object every new machine goes through: it caps how many
 * machines the demo makes in an hour and how many one address may make, and
 * how many are alive at once, across every visitor and from one address
 * (`bounds`). A machine is alive here from when it is made until it tells the
 * gate it is gone (`gone`), or at the latest until its maximum age.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { type Bounds, bounds, limits, type VARS } from './limits.ts'

/** An admitted machine is deleted at `maxAt` at the latest: its maximum age from now. */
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

/** What a click is told when every machine is taken. */
const FULL =
  'Every machine the demo keeps is taken right now. Try again later, when one has ended.'
/** What a click is told when its address holds its share. */
const ADDRESS =
  'This address holds as many machines as it may. Use one of them, or try again when one has ended.'

/** What the gate reads of the Worker's bindings (`env.ts` has them all). */
type GateEnv = { [Name in (typeof VARS)[keyof typeof VARS]]?: string }

export class Gate extends DurableObject<GateEnv> {
  readonly #bounds: Bounds

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env)
    this.#bounds = bounds(env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS made (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
    )
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS live (id TEXT PRIMARY KEY, who TEXT NOT NULL, until INTEGER NOT NULL)',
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
    // A machine past its maximum age has ended, whether or not it said so:
    // the age it was made with, should the setting have changed since.
    sql.exec('DELETE FROM live WHERE until <= ?', now)
    const live = sql.exec('SELECT count(*) AS n FROM live').one().n as number
    if (live >= this.#bounds.liveMachines) return { ok: false, reason: FULL }
    const held = sql
      .exec('SELECT count(*) AS n FROM live WHERE who = ?', who)
      .one().n as number
    if (held >= this.#bounds.addressMachines)
      return { ok: false, reason: ADDRESS }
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
    const maxAt = now + this.#bounds.maxAgeMs
    sql.exec('INSERT INTO live VALUES (?, ?, ?)', id, who, maxAt)
    return { ok: true, maxAt }
  }

  /** A machine has been deleted, or was never made: it no longer counts as alive. */
  async gone(id: string): Promise<void> {
    this.ctx.storage.sql.exec('DELETE FROM live WHERE id = ?', id)
  }
}
