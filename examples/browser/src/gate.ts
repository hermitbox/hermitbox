/**
 * The one Durable Object every browser goes through: it caps how many browsers the demo makes in
 * an hour and how many one address may make, how many it keeps at once, overall and from one
 * address, and how many are in the host's memory at once (`bounds`).
 *
 * A browser is in memory while it is awake and while it sleeps after a visit, so coming back is
 * a resume. When a browser needs memory and the host has none left, the gate stops the browser
 * that has been asleep the longest: it keeps its files (cookies, history, the tabs it had open)
 * and starts again on its next visit. Only when every browser in memory is being used is a
 * visitor told the demo is full.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each entry once the window
 * it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { type Bounds, bounds, limits, type VARS } from './limits.ts'

/** An admitted browser is deleted at `maxAt` at the latest: its maximum age from now. */
export type Admission =
  | { ok: true; maxAt: number }
  | { ok: false; reason: string }
export type Room = { ok: true } | { ok: false; reason: string }

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** What a visitor is told when every browser in memory is in use. */
export const BUSY =
  'Every browser the demo runs is in use right now. Try again in a few minutes.'
/** What a click is told when the demo keeps all the browsers it keeps. */
export const FULL =
  'The demo keeps as many browsers as it can right now. Try again later, when one has ended.'
/** What a click is told when its address holds its share. */
export const ADDRESS =
  'This address holds as many browsers as it may. Use one of them, or try again when one has ended.'

/** What the gate asks of a browser's object (`browser.ts`, which imports this file). */
type Evicts = Rpc.DurableObjectBranded & { evict(): Promise<void> }

/** What the gate reads of the Worker's bindings (`env.ts` has them all). */
type GateEnv = { [Name in (typeof VARS)[keyof typeof VARS]]?: string } & {
  BROWSERS: DurableObjectNamespace<Evicts>
}

export class Gate extends DurableObject<GateEnv> {
  readonly #bounds: Bounds

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env)
    this.#bounds = bounds(env)
    const sql = ctx.storage.sql
    // The screenshot demo's tables, before browsers ran on a Hermitbox host.
    sql.exec('DROP TABLE IF EXISTS live')
    sql.exec('DROP TABLE IF EXISTS pages')
    sql.exec(
      'CREATE TABLE IF NOT EXISTS made (id TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)',
    )
    // memory: 1 while the browser is awake or asleep with its memory; awake: 1 while a page
    // shows it; used: its last use, which picks the one to stop when memory runs out.
    sql.exec(
      'CREATE TABLE IF NOT EXISTS kept (id TEXT PRIMARY KEY, who TEXT NOT NULL, until INTEGER NOT NULL, memory INTEGER NOT NULL, awake INTEGER NOT NULL, used INTEGER NOT NULL)',
    )
  }

  /** Admits one new browser for `address`, with its memory, or says why not. */
  async admit(id: string, address: string, now: number): Promise<Admission> {
    // Hashed first: no await between counting and inserting, so two
    // admissions can't both see room for one.
    const who = await digest(address)
    const sql = this.ctx.storage.sql
    const keep = Math.max(HOUR_MS, limits.perAddressWindowMs)
    sql.exec('DELETE FROM made WHERE at < ?', now - keep)
    // A browser past its maximum age has ended, whether or not it said so.
    sql.exec('DELETE FROM kept WHERE until <= ?', now)
    const kept = sql.exec('SELECT count(*) AS n FROM kept').one().n as number
    if (kept >= this.#bounds.keptBrowsers) return { ok: false, reason: FULL }
    const held = sql
      .exec('SELECT count(*) AS n FROM kept WHERE who = ?', who)
      .one().n as number
    if (held >= this.#bounds.addressBrowsers)
      return { ok: false, reason: ADDRESS }
    const made = sql
      .exec('SELECT count(*) AS n FROM made WHERE at >= ?', now - HOUR_MS)
      .one().n as number
    if (made >= limits.browsersPerHour)
      return {
        ok: false,
        reason:
          'The demo has made all the browsers it makes in an hour. Try again later.',
      }
    const mine = sql
      .exec(
        'SELECT count(*) AS n FROM made WHERE who = ? AND at >= ?',
        who,
        now - limits.perAddressWindowMs,
      )
      .one().n as number
    if (mine >= limits.perAddress)
      return {
        ok: false,
        reason:
          'You have made several browsers in the last hour. Try again later.',
      }
    const victim = this.#makeRoom(now)
    if (victim === null) return { ok: false, reason: BUSY }
    const maxAt = now + this.#bounds.maxAgeMs
    sql.exec('INSERT INTO made VALUES (?, ?, ?)', id, who, now)
    sql.exec('INSERT INTO kept VALUES (?, ?, ?, 1, 1, ?)', id, who, maxAt, now)
    await this.#evict(victim)
    return { ok: true, maxAt }
  }

  /** Memory for a kept browser about to wake or start; the browser counts as awake from here. */
  async room(id: string, now: number): Promise<Room> {
    const sql = this.ctx.storage.sql
    sql.exec('DELETE FROM kept WHERE until <= ?', now)
    const row = sql
      .exec('SELECT memory FROM kept WHERE id = ?', id)
      .toArray()[0]
    if (!row) return { ok: false, reason: 'no such browser' }
    let victim: string | undefined
    if (!row.memory) {
      const made = this.#makeRoom(now)
      if (made === null) return { ok: false, reason: BUSY }
      victim = made
    }
    sql.exec(
      'UPDATE kept SET memory = 1, awake = 1, used = ? WHERE id = ?',
      now,
      id,
    )
    await this.#evict(victim)
    return { ok: true }
  }

  /** A browser's page closed and it went to sleep with its memory. */
  asleep(id: string, now: number): void {
    this.ctx.storage.sql.exec(
      'UPDATE kept SET awake = 0, used = ? WHERE id = ?',
      now,
      id,
    )
  }

  /** A browser left memory by itself (its sleep stopped it, or its wake failed). */
  stopped(id: string): void {
    this.ctx.storage.sql.exec(
      'UPDATE kept SET memory = 0, awake = 0 WHERE id = ?',
      id,
    )
  }

  /** A browser has been deleted, or was never made: it no longer counts. */
  gone(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM kept WHERE id = ?', id)
  }

  /** How many browsers are in memory and how many are kept, for the page to show. */
  counts(now: number): { live: number; kept: number; liveMax: number } {
    const sql = this.ctx.storage.sql
    return {
      live: sql
        .exec(
          'SELECT count(*) AS n FROM kept WHERE memory = 1 AND until > ?',
          now,
        )
        .one().n as number,
      kept: sql
        .exec('SELECT count(*) AS n FROM kept WHERE until > ?', now)
        .one().n as number,
      liveMax: this.#bounds.liveBrowsers,
    }
  }

  /** Makes room in memory for one more browser: '' when there is room already, the id of the
   * sleeping browser to stop (already counted out of memory), or null when every browser in
   * memory is awake. Synchronous, so two callers can't take the same room. */
  #makeRoom(now: number): string | null {
    const sql = this.ctx.storage.sql
    const live = sql
      .exec(
        'SELECT count(*) AS n FROM kept WHERE memory = 1 AND until > ?',
        now,
      )
      .one().n as number
    if (live < this.#bounds.liveBrowsers) return ''
    const oldest = sql
      .exec(
        'SELECT id FROM kept WHERE memory = 1 AND awake = 0 ORDER BY used LIMIT 1',
      )
      .toArray()[0]
    if (!oldest) return null
    sql.exec('UPDATE kept SET memory = 0 WHERE id = ?', oldest.id)
    return oldest.id as string
  }

  /** Stops a sleeping browser to free its memory; its files stay for its next visit. */
  async #evict(victim: string | undefined): Promise<void> {
    if (!victim) return
    await this.env.BROWSERS.get(this.env.BROWSERS.idFromName(victim))
      .evict()
      .catch(() => undefined)
  }
}
