// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One visitor's database: a Durable Object that holds its name, its
 * password, the id of its Hermitbox sandbox and its deadlines, and does what
 * the page asks of it: make it (from the template, or as a fork of another),
 * say how it is, run a query, put it to sleep, delete it.
 *
 * The sleep is Hermitbox's: it sleeps the sandbox after `limits.idleS` with no
 * connection, and the next connection (a `psql` through the host's edge, or
 * a query from the page) wakes it. Each wake Hermitbox records is read back
 * from the sandbox's events, with what woke it and how long it took, so the
 * page shows wakes it didn't cause too.
 *
 * Not for the page, the gate or the routes (worker.ts, gate.ts), nor the
 * sandbox's settings (sandbox.ts).
 */
import { DurableObject } from 'cloudflare:workers'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../../control/src/durations.ts'
import type { Gate } from './gate.ts'
import { bounds, limits, renewed } from './limits.ts'
import {
  type Answer,
  awake,
  type Cursor,
  certificate,
  client,
  dataBytes,
  discard,
  find,
  fork,
  type HermitboxEnv,
  make,
  publicPort,
  query,
  setPassword,
  type Wake,
  wakes,
} from './sandbox.ts'

/** A new database, as the Worker makes it. */
export interface Made {
  id: string
  name: string
  password: string
  createdAt: number
  /** When it is deleted unless it is used. */
  expiresAt: number
  /** When it is deleted however often it is used: its maximum age. */
  maxAt: number
}

type Meta = Made & {
  sandbox: string
  port?: number
  /** The name of the database this one was forked from. */
  forkOf?: string
  renewedAt: number
  /** The wakes Hermitbox recorded, newest last, and where reading the
   * sandbox's events left off. */
  wakes: Wake[]
  cursor?: Cursor
  dataBytes?: number
  /** Its self-signed TLS certificate, which the page's `psql` line pins. */
  certificate: string
}

export interface Status {
  id: string
  name: string
  forkOf?: string
  createdAt: number
  expiresAt: number
  state: 'awake' | 'asleep' | 'gone'
  host: string
  port?: number
  password: string
  wakes: Wake[]
  idleS: number
  dataBytes?: number
  maxDataBytes: number
}

/** What a request got: done, or refused with a reason and the HTTP status
 * the Worker answers with. */
export type Refusal = { refused: true; status: number; reason: string }
export type Done = { refused: false; ms: number } | Refusal
export type Ran = ({ refused: false; wokeMs?: number } & Answer) | Refusal

/** The Worker's bindings a database uses (`env.ts` has them all). */
export type DatabaseEnv = HermitboxEnv & {
  GATE: DurableObjectNamespace<Gate>
  POSTGRES_HOST: string
  POSTGRES_AWAKE?: string
}

const GONE = 'This database is gone.'

export class Database extends DurableObject<DatabaseEnv> {
  async #meta(): Promise<Meta | undefined> {
    return this.ctx.storage.get<Meta>('meta')
  }

  async #save(meta: Meta) {
    await this.ctx.storage.put('meta', meta)
  }

  #hb() {
    return client(this.env)
  }

  /** Refuses a start when the demo's awake databases are at their cap. */
  async #room(): Promise<Refusal | undefined> {
    const cap = bounds(this.env).awake
    if ((await awake(this.#hb())) < cap) return undefined
    return {
      refused: true,
      status: StatusCodes.SERVICE_UNAVAILABLE,
      reason: `${cap} databases are awake on the demo's server right now, the most it runs at once. Try again in a minute: a database nobody is connected to sleeps after ${limits.idleS} s.`,
    }
  }

  /** Makes the database and its sandbox from the template; the Worker calls
   * it once. Says how long Hermitbox took. */
  async create(made: Made): Promise<Done> {
    if (await this.#meta()) throw new Error('this database exists')
    const full = await this.#room()
    if (full) return full
    const ttlS = Math.ceil((made.maxAt - Date.now()) / SECOND_MS)
    const started = Date.now()
    const box = await make(this.#hb(), made.id, made.password, ttlS)
    const pem = await certificate(box)
    const ms = Date.now() - started
    await this.#begin(made, box.id, pem, publicPort(box))
    return { refused: false, ms }
  }

  /** Makes the database as a copy of `parent`'s sandbox as it is now, with
   * its own password. Says how long Hermitbox took, the copy included. */
  async createFork(
    made: Made,
    parent: { sandbox: string; name: string },
  ): Promise<Done> {
    if (await this.#meta()) throw new Error('this database exists')
    const full = await this.#room()
    if (full) return full
    const found = await find(this.#hb(), parent.sandbox)
    if (found.state === 'gone')
      return { refused: true, status: StatusCodes.GONE, reason: GONE }
    const ttlS = Math.ceil((made.maxAt - Date.now()) / SECOND_MS)
    const started = Date.now()
    const box = await fork(found.box, made.id, ttlS)
    let pem: string
    try {
      await setPassword(box, made.password)
      pem = await certificate(box)
    } catch (error) {
      await box.delete()
      throw error
    }
    const ms = Date.now() - started
    await this.#begin(made, box.id, pem, publicPort(box), parent.name)
    return { refused: false, ms }
  }

  async #begin(
    made: Made,
    sandbox: string,
    pem: string,
    port?: number,
    forkOf?: string,
  ) {
    await this.#save({
      ...made,
      sandbox,
      certificate: pem,
      port,
      forkOf,
      renewedAt: made.createdAt,
      wakes: [],
    })
    await this.ctx.storage.setAlarm(this.#nextCheck(made.expiresAt))
  }

  #nextCheck(expiresAt: number) {
    return Math.min(expiresAt, Date.now() + limits.checkMs)
  }

  /** The certificate `psql` pins for this database; null once it is gone. */
  async certificate(): Promise<string | null> {
    return (await this.#meta())?.certificate ?? null
  }

  /** What a fork needs of this database. */
  async source(): Promise<{ sandbox: string; name: string } | null> {
    const meta = await this.#meta()
    return meta ? { sandbox: meta.sandbox, name: meta.name } : null
  }

  /** The database as the page shows it, with its sandbox's state and the
   * wakes Hermitbox recorded; null once it is gone. A visit is a use. */
  async status(): Promise<Status | null> {
    let meta = await this.#meta()
    if (!meta) return null
    const hb = this.#hb()
    const found = await find(hb, meta.sandbox)
    if (found.state === 'gone') {
      await this.remove()
      return null
    }
    meta = await this.#read(meta, found.box)
    const renew = renewed(meta, Date.now())
    if (renew) {
      meta = {
        ...meta,
        ...renew,
        dataBytes: (await dataBytes(found.box)) ?? meta.dataBytes,
      }
      await this.#save(meta)
    }
    return {
      id: meta.id,
      name: meta.name,
      forkOf: meta.forkOf,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      state: found.state,
      host: this.env.POSTGRES_HOST,
      port: meta.port,
      password: meta.password,
      wakes: meta.wakes,
      idleS: limits.idleS,
      dataBytes: meta.dataBytes,
      maxDataBytes: limits.dataBytes,
    }
  }

  /** Reads the wakes Hermitbox recorded since the last read, and keeps the
   * newest few. */
  async #read(meta: Meta, box: Parameters<typeof wakes>[0]): Promise<Meta> {
    const read = await wakes(box, meta.cursor)
    if (read.cursor?.id === meta.cursor?.id) return meta
    const next = {
      ...meta,
      wakes: [...meta.wakes, ...read.wakes].slice(-limits.wakesShown),
      cursor: read.cursor,
    }
    await this.#save(next)
    return next
  }

  /** Runs `sql` from the page, waking the database first when it sleeps and
   * the demo has room; says how long the wake took. */
  async sql(text: string): Promise<Ran> {
    const meta = await this.#meta()
    if (!meta) return { refused: true, status: StatusCodes.GONE, reason: GONE }
    const found = await find(this.#hb(), meta.sandbox)
    if (found.state === 'gone') {
      await this.remove()
      return { refused: true, status: StatusCodes.GONE, reason: GONE }
    }
    let wokeMs: number | undefined
    if (found.state === 'asleep') {
      const full = await this.#room()
      if (full) return full
      const started = Date.now()
      try {
        await found.box.wake()
      } catch (error) {
        // The host's own memory is shared with other demos, so it can be
        // full while this demo is under its cap.
        return {
          refused: true,
          status: StatusCodes.SERVICE_UNAVAILABLE,
          reason: `The demo's server couldn't wake ${meta.name} right now (${error instanceof Error ? error.message : String(error)}). Its data is kept; try again in a minute.`,
        }
      }
      wokeMs = Date.now() - started
    }
    const answer = await query(found.box, text)
    return { refused: false, ...answer, wokeMs }
  }

  /** Puts the database to sleep now, as Hermitbox would after `idleS`; an
   * open connection is cut. Says how long it took. */
  async sleep(): Promise<Done> {
    const meta = await this.#meta()
    if (!meta) return { refused: true, status: StatusCodes.GONE, reason: GONE }
    const found = await find(this.#hb(), meta.sandbox)
    if (found.state === 'gone')
      return { refused: true, status: StatusCodes.GONE, reason: GONE }
    const started = Date.now()
    if (found.state === 'awake') await found.box.sleep()
    return { refused: false, ms: Date.now() - started }
  }

  /** Deletes the database's sandbox and everything stored here, now. */
  async remove() {
    const meta = await this.#meta()
    if (meta) {
      const found = await find(this.#hb(), meta.sandbox)
      if (found.state !== 'gone') await found.box.delete()
      await this.env.GATE.get(this.env.GATE.idFromName('gate')).gone(meta.id)
    }
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  /** Deletes what a make or a fork that failed left of database `id`. */
  async abandon(id: string) {
    await discard(this.#hb(), id)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  /** Every `checkMs`: a connection that woke the database since the last
   * check counts as a use; a database past `dataBytes` or its deadline is
   * deleted. */
  async alarm() {
    let meta = await this.#meta()
    if (!meta) return
    const found = await find(this.#hb(), meta.sandbox)
    if (found.state === 'gone') return this.remove()
    meta = await this.#read(meta, found.box)
    const last = meta.wakes.at(-1)
    const used = last ? Date.parse(last.at) : 0
    const renew = used > meta.renewedAt ? renewed(meta, used) : undefined
    const size = await dataBytes(found.box)
    meta = { ...meta, ...renew, dataBytes: size ?? meta.dataBytes }
    await this.#save(meta)
    if (Date.now() >= meta.expiresAt || (size ?? 0) > limits.dataBytes)
      return this.remove()
    await this.ctx.storage.setAlarm(this.#nextCheck(meta.expiresAt))
  }
}
