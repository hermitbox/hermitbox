/**
 * The one Durable Object every sign-in and every fork goes through: it caps
 * how many machines the demo makes in an hour and how many sign-ins one
 * address may make, and keeps which machines each sign-in owns.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { limits } from './limits.ts'

export type Admission = { ok: true } | { ok: false; reason: string }

export async function digest(text: string): Promise<string> {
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
      'CREATE TABLE IF NOT EXISTS made (id TEXT PRIMARY KEY, who TEXT NOT NULL, owner TEXT NOT NULL, key TEXT, at INTEGER NOT NULL, until INTEGER NOT NULL, ready INTEGER NOT NULL)',
    )
    // Personal URLs, by a SHA-256 of their secret: the secret itself is never stored.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS urls (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, machine TEXT NOT NULL, until INTEGER NOT NULL)',
    )
  }

  /** Keeps personal URL `hash` for sign-in `owner` and its first machine, until `until`. */
  keepUrl(hash: string, owner: string, machine: string, until: number): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO urls VALUES (?, ?, ?, ?)',
      hash,
      owner,
      machine,
      until,
    )
  }

  /** The sign-in personal URL `hash` stands for, while it lives. */
  byUrl(hash: string, now: number): { owner: string; machine: string } | null {
    const sql = this.ctx.storage.sql
    sql.exec('DELETE FROM urls WHERE until <= ?', now)
    const row = sql
      .exec('SELECT owner, machine FROM urls WHERE hash = ?', hash)
      .toArray()[0]
    return row ? { owner: String(row.owner), machine: String(row.machine) } : null
  }

  /** Admits a sign-in's first machine for `address`, or says why not. */
  async signIn(
    id: string,
    owner: string,
    address: string,
    now: number,
  ): Promise<Admission> {
    // Hashed first: no await between counting and inserting.
    const who = await digest(address)
    const full = this.#full(now)
    if (full) return full
    const signIns = this.ctx.storage.sql
      .exec(
        'SELECT count(*) AS n FROM made WHERE key IS NULL AND at >= ?',
        now - HOUR_MS,
      )
      .one().n as number
    if (signIns >= limits.signInsPerHour)
      return {
        ok: false,
        reason:
          'The demo has taken all the sign-ins it takes in an hour. Try again later.',
      }
    const mine = this.ctx.storage.sql
      .exec(
        'SELECT count(*) AS n FROM made WHERE who = ? AND key IS NULL AND at >= ?',
        who,
        now - limits.perAddressWindowMs,
      )
      .one().n as number
    if (mine >= limits.perAddress)
      return {
        ok: false,
        reason:
          'You have signed in several times in the last hour. Try again later.',
      }
    this.ctx.storage.sql.exec(
      'INSERT INTO made VALUES (?, ?, ?, NULL, ?, ?, 1)',
      id,
      who,
      owner,
      now,
      now + limits.lifetimeMs,
    )
    return { ok: true }
  }

  /**
   * Admits a fork for sign-in `owner`. `key` makes a retried fork give back
   * the machine the first one made: `{ ok: true, id }` with `existing`.
   */
  fork(
    id: string,
    owner: string,
    key: string | undefined,
    now: number,
  ): Admission & { id?: string; existing?: boolean } {
    const sql = this.ctx.storage.sql
    if (key !== undefined) {
      const row = sql
        .exec(
          'SELECT id, ready FROM made WHERE owner = ? AND key = ?',
          owner,
          key,
        )
        .toArray()[0]
      // The first request with this key is still copying: no id until it's made.
      if (row && Number(row.ready) !== 1)
        return {
          ok: false,
          reason:
            'A fork with this key is still being made. Try again in a few seconds.',
        }
      if (row) return { ok: true, id: String(row.id), existing: true }
    }
    const full = this.#full(now)
    if (full) return full
    const root = sql
      .exec(
        'SELECT until FROM made WHERE owner = ? AND key IS NULL AND until > ?',
        owner,
        now,
      )
      .toArray()[0]
    if (!root) return { ok: false, reason: 'This sign-in has expired.' }
    const mine = sql
      .exec('SELECT count(*) AS n FROM made WHERE owner = ?', owner)
      .one().n as number
    if (mine >= limits.machinesPerSignIn)
      return {
        ok: false,
        reason: `A sign-in has at most ${limits.machinesPerSignIn} machines, forks included.`,
      }
    // A fork lives as long as its sign-in's first machine.
    sql.exec(
      "INSERT INTO made VALUES (?, '', ?, ?, ?, ?, 0)",
      id,
      owner,
      key ?? `fork-${id}`,
      now,
      Number(root.until),
    )
    return { ok: true, id }
  }

  /** The fork sign-in `owner` made with `key`, and whether it is made yet. */
  keyedFork(owner: string, key: string): { id: string; ready: boolean } | null {
    const row = this.ctx.storage.sql
      .exec(
        'SELECT id, ready FROM made WHERE owner = ? AND key = ?',
        owner,
        key,
      )
      .toArray()[0]
    return row ? { id: String(row.id), ready: Number(row.ready) === 1 } : null
  }

  /** Marks fork `id` made: listed, and given to a retry with its key. */
  ready(id: string): void {
    this.ctx.storage.sql.exec('UPDATE made SET ready = 1 WHERE id = ?', id)
  }

  /** Forgets a fork that couldn't be made, so it doesn't count. */
  drop(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM made WHERE id = ?', id)
  }

  /** The machines sign-in `owner` made that haven't expired, oldest first, with their deadline. */
  machines(owner: string, now: number): { id: string; until: number }[] {
    return this.ctx.storage.sql
      .exec(
        'SELECT id, until FROM made WHERE owner = ? AND until > ? AND ready = 1 ORDER BY at',
        owner,
        now,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), until: Number(r.until) }))
  }

  #full(now: number): Admission | null {
    const sql = this.ctx.storage.sql
    const keep = Math.max(HOUR_MS, limits.perAddressWindowMs)
    sql.exec('DELETE FROM made WHERE at < ? AND until < ?', now - keep, now)
    const made = sql
      .exec('SELECT count(*) AS n FROM made WHERE at >= ?', now - HOUR_MS)
      .one().n as number
    if (made >= limits.signInsPerHour * limits.machinesPerSignIn)
      return {
        ok: false,
        reason:
          'The demo has made all the machines it makes in an hour. Try again later.',
      }
    return null
  }
}
