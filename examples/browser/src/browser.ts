/**
 * One visitor's browser: a Durable Object that loads the pages its visitor
 * types, through the engine Worker (engine.ts), and keeps each page's
 * screenshot in its own SQLite (pages.ts), so the visitor finds them again
 * when they come back. One page loads at a time.
 *
 * It is deleted, with every row it stored, `limits.lifetimeMs` after its last
 * use, and at the latest at its maximum age (an alarm). Not for the caps
 * across visitors (gate.ts) or the routes (worker.ts).
 */
import { DurableObject } from 'cloudflare:workers'
import { type EngineEnv, screenshot } from './engine.ts'
import type { Gate } from './gate.ts'
import { HOUR_MS } from '../../../control/src/durations.ts'
import { limits, RENEW_STEP_MS } from './limits.ts'
import {
  createPageTables,
  keepVisit,
  loadedSince,
  shot,
  type Visit,
  visits,
} from './pages.ts'

/** What the object reads of the Worker's bindings (`env.ts` has them all). */
type BrowserEnv = EngineEnv & { GATE: DurableObjectNamespace<Gate> }

export interface State {
  name: string
  createdAt: number
  /** When it is deleted unless used. */
  expiresAt: number
  /** When it is deleted however often it is used. */
  maxAt: number
  visits: Visit[]
  /** A page is loading now. */
  busy: boolean
  /** Pages it may still load this hour. */
  pagesLeftThisHour: number
}

export type Loaded = { ok: true; visit: Visit } | { ok: false; error: string }

export class Browser extends DurableObject<BrowserEnv> {
  #made: boolean
  #busy = false
  /** Set once the deadline starts the teardown: no use renews it after. */
  #expired = false

  constructor(ctx: DurableObjectState, env: BrowserEnv) {
    super(ctx, env)
    // Only read here: a request for an id nobody made must leave no storage.
    const table = ctx.storage.sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
      )
      .toArray()
    this.#made = table.length > 0 && this.#meta('expiresAt') !== undefined
  }

  /** Makes the browser and its deadlines; the Worker calls it once. */
  async create(made: {
    id: string
    name: string
    createdAt: number
    expiresAt: number
    maxAt: number
  }): Promise<void> {
    if (this.#made) throw new Error('this browser exists')
    const sql = this.ctx.storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v)')
    createPageTables(sql)
    this.#setMeta('id', made.id)
    this.#setMeta('name', made.name)
    this.#setMeta('createdAt', made.createdAt)
    this.#setMeta('usedAt', made.createdAt)
    this.#setMeta('maxAt', made.maxAt)
    this.#setMeta('expiresAt', made.expiresAt)
    this.#made = true
    await this.ctx.storage.setAlarm(made.expiresAt)
  }

  /** The browser and its pages, or null for one nobody made; reading it is a use. */
  async state(): Promise<State | null> {
    if (!this.#made) return null
    await this.#used()
    return this.#state()
  }

  /** Loads `url` and keeps its screenshot, or says why not. */
  async visit(url: string): Promise<Loaded> {
    if (!this.#made || this.#expired)
      return { ok: false, error: 'no such browser' }
    await this.#used()
    if (this.#busy)
      return { ok: false, error: 'A page is still loading. Wait for it.' }
    const now = Date.now()
    if (this.#hourLeft(now) <= 0)
      return {
        ok: false,
        error: `This browser has loaded its ${limits.pagesPerBrowserHour} pages for the hour. Try again later.`,
      }
    this.#busy = true
    try {
      // Counted before the page loads: a page that fails still used the engine.
      const gate = this.env.GATE.get(this.env.GATE.idFromName('gate'))
      const allowed = await gate.page(now)
      if (!allowed.ok) return { ok: false, error: allowed.reason }
      const started = Date.now()
      const got = await screenshot(this.env, url, limits.pageTimeoutMs)
      const ms = Date.now() - started
      // The deadline may have deleted the browser while the page loaded.
      if (this.#expired || !this.#made)
        return { ok: false, error: 'no such browser' }
      const png =
        got.ok && got.png.byteLength <= limits.pngBytes ? got.png : null
      const error = got.ok
        ? png
          ? null
          : 'the screenshot was larger than this demo keeps'
        : got.message
      const visit = keepVisit(
        this.ctx.storage.sql,
        { url, at: now, ms, error },
        png,
      )
      return { ok: true, visit }
    } finally {
      this.#busy = false
    }
  }

  /** Visit `i`'s screenshot, or null. */
  png(i: number): Uint8Array | null {
    if (!this.#made) return null
    return shot(this.ctx.storage.sql, i)
  }

  /** The deadline: the browser and every row it stored are deleted. */
  async alarm(): Promise<void> {
    if (!this.#made) return
    // A use moved the deadline after this alarm was due.
    const expiresAt = Number(this.#meta('expiresAt') ?? 0)
    if (Date.now() < expiresAt) {
      await this.ctx.storage.setAlarm(expiresAt)
      return
    }
    this.#expired = true
    // The gate counts it as alive until told; a failure here has the alarm
    // tried again, before anything is deleted.
    const id = this.#meta('id')
    if (typeof id === 'string')
      await this.env.GATE.get(this.env.GATE.idFromName('gate')).gone(id)
    this.#made = false
    await this.ctx.storage.deleteAll()
  }

  /**
   * A use: the deadline moves to `limits.lifetimeMs` from now, or to the
   * maximum age if sooner, once the last use is `RENEW_STEP_MS` old.
   */
  async #used(): Promise<void> {
    if (this.#expired) return
    const now = Date.now()
    if (now - Number(this.#meta('usedAt') ?? 0) < RENEW_STEP_MS) return
    this.#setMeta('usedAt', now)
    const maxAt = Number(this.#meta('maxAt'))
    const expiresAt = Math.min(now + limits.lifetimeMs, maxAt)
    if (expiresAt <= Number(this.#meta('expiresAt'))) return
    this.#setMeta('expiresAt', expiresAt)
    await this.ctx.storage.setAlarm(expiresAt)
  }

  #hourLeft(now: number): number {
    const loaded = loadedSince(this.ctx.storage.sql, now - HOUR_MS)
    return Math.max(0, limits.pagesPerBrowserHour - loaded)
  }

  #state(): State {
    const now = Date.now()
    return {
      name: String(this.#meta('name')),
      createdAt: Number(this.#meta('createdAt')),
      expiresAt: Number(this.#meta('expiresAt')),
      maxAt: Number(this.#meta('maxAt')),
      visits: visits(this.ctx.storage.sql),
      busy: this.#busy,
      pagesLeftThisHour: this.#hourLeft(now),
    }
  }

  #meta(key: string): unknown {
    return this.ctx.storage.sql
      .exec('SELECT v FROM meta WHERE k = ?', key)
      .toArray()[0]?.v
  }

  #setMeta(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO meta VALUES (?, ?)',
      key,
      value,
    )
  }
}
