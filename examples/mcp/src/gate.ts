/**
 * The one Durable Object every sign-in and every fork goes through: it caps
 * how many machines the demo makes in an hour, how many sign-ins one address
 * may make, and how many machines are alive at once, across every sign-in and
 * from one address (`bounds`), and keeps which machines each sign-in owns. A
 * sign-in, its URL and its machines end together, `limits.lifetimeMs` after
 * its last use (`use`), and at the latest at its maximum age.
 *
 * It stores a SHA-256 of the address, never the address, and forgets each
 * entry once the window it counts in has passed.
 */
import { DurableObject } from 'cloudflare:workers'
import { HOUR_MS } from '../../../control/src/durations.ts'
import {
  type Bounds,
  bounds,
  limits,
  RENEW_STEP_MS,
  type VARS,
} from './limits.ts'

/** An admitted sign-in or fork ends at `until` unless it is used. */
export type Admission =
  | { ok: true; until: number }
  | { ok: false; reason: string }

/** What a sign-in or a fork is told when every machine is taken. */
const FULL =
  'Every machine the demo keeps is taken right now. Try again later, when one has ended.'
/** What a sign-in or a fork is told when its address holds its share. */
const ADDRESS =
  'This address holds as many machines as it may, forks included. Use the ones it has, or try again when one has ended.'

/** What a machine answers the gate (`machine.ts`), named here so the two don't import each other. */
type Kept = { keep(owner: string, expiresAt: number): Promise<void> }

/** What the gate reads of the Worker's bindings (`env.ts` has them all). */
type GateEnv = { [Name in (typeof VARS)[keyof typeof VARS]]?: string } & {
  MACHINE: DurableObjectNamespace
}

export async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export class Gate extends DurableObject<GateEnv> {
  readonly #bounds: Bounds

  constructor(ctx: DurableObjectState, env: GateEnv) {
    super(ctx, env)
    this.#bounds = bounds(env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS made (id TEXT PRIMARY KEY, who TEXT NOT NULL, owner TEXT NOT NULL, key TEXT, at INTEGER NOT NULL, until INTEGER NOT NULL, ready INTEGER NOT NULL)',
    )
    // A sign-in's maximum age and last use, on its first machine's row; a
    // gate made before they were kept has neither.
    const columns = ctx.storage.sql
      .exec("SELECT name FROM pragma_table_info('made')")
      .toArray()
      .map((row) => String(row.name))
    if (!columns.includes('max_at'))
      ctx.storage.sql.exec('ALTER TABLE made ADD COLUMN max_at INTEGER')
    if (!columns.includes('used'))
      ctx.storage.sql.exec('ALTER TABLE made ADD COLUMN used INTEGER')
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
    const full = this.#full(now) ?? this.#live(who, now)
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
    const maxAt = now + this.#bounds.maxAgeMs
    const until = Math.min(now + limits.lifetimeMs, maxAt)
    this.ctx.storage.sql.exec(
      'INSERT INTO made (id, who, owner, key, at, until, ready, max_at, used) VALUES (?, ?, ?, NULL, ?, ?, 1, ?, ?)',
      id,
      who,
      owner,
      now,
      until,
      maxAt,
      now,
    )
    return { ok: true, until }
  }

  /**
   * Records a use by sign-in `owner`: once its last is `RENEW_STEP_MS` old,
   * its machines, its URL and the sign-in move to `limits.lifetimeMs` from
   * now, or to its maximum age if sooner. Each machine is moved before the
   * gate records its new deadline, and only the machines that were: one that
   * failed, or a fork admitted meanwhile, keeps its deadline until a later
   * use moves it, even once the first machine is at its maximum age.
   */
  async use(owner: string, now: number): Promise<void> {
    const sql = this.ctx.storage.sql
    const root = sql
      .exec(
        'SELECT id, until, max_at, coalesce(used, at) AS used FROM made WHERE owner = ? AND key IS NULL AND until > ?',
        owner,
        now,
      )
      .toArray()[0]
    if (!root || now - Number(root.used) < RENEW_STEP_MS) return
    // A sign-in made before maximum ages were kept ends where it was going to.
    const until = Math.min(
      now + limits.lifetimeMs,
      Number(root.max_at ?? root.until),
    )
    // Every machine short of that deadline, the first one included unless it
    // is there already: one a failed renewal left behind is caught up too.
    const ids = sql
      .exec(
        'SELECT id FROM made WHERE owner = ? AND until > ? AND until < ?',
        owner,
        now,
        until,
      )
      .toArray()
      .map((row) => String(row.id))
    const moved = await Promise.allSettled(
      ids.map((id) =>
        (
          this.env.MACHINE.get(
            this.env.MACHINE.idFromName(id),
          ) as unknown as Kept
        ).keep(owner, until),
      ),
    )
    const kept = ids.filter((_, i) => moved[i].status === 'fulfilled')
    sql.exec(
      'UPDATE made SET until = max(until, ?) WHERE id IN (SELECT value FROM json_each(?))',
      until,
      JSON.stringify(kept),
    )
    // The sign-in's use is recorded, and its URL moved, only with its first
    // machine: a renewal that failed there is tried again by the next use.
    const rootId = String(root.id)
    if (ids.includes(rootId) && !kept.includes(rootId)) return
    sql.exec(
      'UPDATE made SET used = max(coalesce(used, at), ?) WHERE id = ?',
      now,
      rootId,
    )
    sql.exec(
      'UPDATE urls SET until = max(until, (SELECT until FROM made WHERE id = ?)) WHERE owner = ?',
      rootId,
      owner,
    )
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
          'SELECT id, ready, until FROM made WHERE owner = ? AND key = ?',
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
      if (row)
        return {
          ok: true,
          id: String(row.id),
          existing: true,
          until: Number(row.until),
        }
    }
    const root = sql
      .exec(
        'SELECT who, until, max_at FROM made WHERE owner = ? AND key IS NULL AND until > ?',
        owner,
        now,
      )
      .toArray()[0]
    if (!root) return { ok: false, reason: 'This sign-in has expired.' }
    const full = this.#full(now) ?? this.#live(String(root.who), now)
    if (full) return full
    const mine = sql
      .exec('SELECT count(*) AS n FROM made WHERE owner = ?', owner)
      .one().n as number
    if (mine >= limits.machinesPerSignIn)
      return {
        ok: false,
        reason: `A sign-in has at most ${limits.machinesPerSignIn} machines, forks included.`,
      }
    // A fork lives as long as its sign-in's first machine, and counts against
    // the same address.
    const until = Number(root.until)
    sql.exec(
      'INSERT INTO made (id, who, owner, key, at, until, ready, max_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
      id,
      root.who,
      owner,
      key ?? `fork-${id}`,
      now,
      until,
      root.max_at,
    )
    return { ok: true, id, until }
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

  /** A refusal when the demo, or the address hashed as `who`, holds as many
   * live machines as it may. */
  #live(who: string, now: number): Admission | null {
    const sql = this.ctx.storage.sql
    const live = sql
      .exec('SELECT count(*) AS n FROM made WHERE until > ?', now)
      .one().n as number
    if (live >= this.#bounds.liveMachines) return { ok: false, reason: FULL }
    const held = sql
      .exec(
        'SELECT count(*) AS n FROM made WHERE who = ? AND until > ?',
        who,
        now,
      )
      .one().n as number
    if (held >= this.#bounds.addressMachines)
      return { ok: false, reason: ADDRESS }
    return null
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
