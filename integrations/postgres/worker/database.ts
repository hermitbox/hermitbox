// SPDX-License-Identifier: Apache-2.0
/**
 * One Postgres database: a Durable Object running PGlite, its data directory
 * in the object's SQLite as 8 KiB pages (`pages.ts`).
 *
 * - The first statement makes the database (initdb); later ones run in it.
 * - `sleep` shuts Postgres down cleanly and drops it from memory; the object
 *   can then leave memory too. The next statement wakes it from its pages.
 * - `fork` shuts the database down, copies its pages into another object, and
 *   lets both go on alone: two databases that share a past.
 * - After its policy's idle time with no statement it sleeps by itself. A
 *   database made with an expiry deletes everything it stored when it ends;
 *   one made without lasts until it is deleted.
 *
 * It is abstract: a Worker subclasses it with its `policy` (the demo in
 * `examples/postgres`, the product in `index.ts`). Times are measured by the
 * caller, not here: a Worker's clock stands still while it computes. The
 * object says only what it did (made, woke, ran).
 */

import { DurableObject } from 'cloudflare:workers'
import { PGlite, type Results } from '@electric-sql/pglite'
import { bundle, COMPILED, pglite, vector } from '../generated/modules.ts'
import { PagesFs, type Store } from '../src/pages.ts'
import { untar } from '../src/tar.ts'
import { asWorker, installCompiled } from '../src/wasm.ts'
import {
  answer,
  COPY_IN_REFUSED,
  isCopyIn,
  PROTOCOL,
  Statements,
  tokenOf,
} from '../src/wire.ts'

installCompiled(COMPILED)

/** Where PGlite keeps Postgres's installed files (share/, lib/) in its own file system. */
const PREFIX = '/tmp/pglite'

/**
 * pgvector's files, from PGlite's own bundle, written where Postgres looks
 * for an extension; `CREATE EXTENSION vector` then turns it on. PGlite's own
 * extension loader reads the bundle as a file on Node or a URL elsewhere,
 * and in workerd it takes the Node path, so the files are placed here.
 */
function installVector(pg: PGlite) {
  const fs = (pg as unknown as { Module: { FS: EmscriptenFs } }).Module.FS
  for (const [name, bytes] of untar(new Uint8Array(vector))) {
    const path = `${PREFIX}/${name}`
    fs.mkdirTree(path.slice(0, path.lastIndexOf('/')))
    fs.writeFile(path, bytes)
  }
}

/** What a bridge's WebSocket keeps through hibernation, bounded in size: the backend it began
 * on and its own statement-name prefix. The statements it prepared are Postgres's to list. */
type Wire = { backend?: string; prefix: string }

type EmscriptenFs = {
  mkdirTree(path: string): void
  writeFile(path: string, data: Uint8Array): void
}

/** How the statement found Postgres: already running, woken from pages, or made. */
export type Start = 'running' | 'woke' | 'made'

export type Result = {
  fields: string[]
  rows: string[][]
  rowCount: number
  affected?: number
}

export type Answer =
  | { ok: true; start: Start; results: Result[]; pages: number; bytes: number }
  | {
      ok: false
      start?: Start
      error: { message: string; code?: string; position?: string }
    }

/** One batch of a fork: files, then pages, as rows. */
type Batch = {
  nodes: Record<string, unknown>[]
  pages: { path: string; n: number; data: ArrayBuffer }[]
}

/** What a Worker decides about its databases. */
export type Policy = {
  /** A database nobody sends a statement to is put to sleep after this long. */
  idleMs: number
  /** Pages one database may store, past which it refuses statements. */
  storedBytes: number
  /** The longest statement `run` takes. */
  statementBytes: number
  /** The largest wire-protocol frame a bridge may send (`src/wire.ts`). */
  wireFrameBytes: number
  /** Rows `run` sends back per result; the count says how many there were. */
  rowsShown: number
  /** PGlite's starting memory: its module needs 16 MiB, Postgres a little more. */
  initialMemory: number
  /** For a database made with an expiry: each statement moves it to this long after now, so it
   * ends this long after its last use rather than at a fixed time. */
  keptAfterUseMs?: number
}

/** How far an expiry must move before it is written again: not on every statement. */
const RENEW_STEP_MS = 60_000

/** Pages per fork call: 16 MiB, half of what one RPC message may carry. */
const FORK_BATCH_PAGES = 2048

function shown(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array)
    return `\\x${[...value].map((b) => b.toString(16).padStart(2, '0')).join('')}`
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function result(raw: Results, rowsShown: number): Result {
  const fields = raw.fields.map((field) => field.name)
  // Rows come as arrays (rowMode 'array'): two columns may share a name.
  const rows = (raw.rows as unknown[][])
    .slice(0, rowsShown)
    .map((row) => row.map(shown))
  return {
    fields,
    rows,
    rowCount: raw.rows.length,
    ...(raw.affectedRows !== undefined ? { affected: raw.affectedRows } : {}),
  }
}

export abstract class PostgresDatabase extends DurableObject<object> {
  /** The Worker's limits for its databases. */
  protected abstract readonly policy: Policy
  #pg?: PGlite
  #fs?: PagesFs
  #opening?: Promise<Start>
  /**
   * Names the running Postgres backend. A bridge's WebSocket keeps the one it
   * started on (its attachment): a socket whose backend has gone (a sleep, or
   * the object leaving memory) would otherwise carry on in a fresh backend,
   * with its transaction and prepared statements silently gone.
   */
  #backend?: string
  /** Every statement, sleep and fork, one at a time. */
  #queue: Promise<unknown> = Promise.resolve()

  /**
   * Runs `body` after everything queued before it. A fork copies the stored
   * pages across several awaited calls, and no statement may change them
   * between two of those calls.
   */
  #exclusive<T>(body: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(body, body)
    this.#queue = next.catch(() => undefined)
    return next
  }

  #store(): Store {
    const storage = this.ctx.storage
    return {
      exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
      transaction: (body) => storage.transactionSync(body),
    }
  }

  #meta(key: string): number | undefined {
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
    )
    const row = this.ctx.storage.sql
      .exec('SELECT v FROM meta WHERE k = ?', key)
      .toArray()[0]
    return row ? Number(row.v) : undefined
  }

  #setMeta(key: string, value: number) {
    this.#meta(key)
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO meta VALUES (?, ?)',
      key,
      value,
    )
  }

  /** Marks the object as a database, one that ends at `expiresAt` if given. */
  async create(expiresAt?: number): Promise<void> {
    this.#mustNotBeDeleted()
    this.#setMeta('made', 1)
    if (expiresAt !== undefined) this.#setMeta('expires', expiresAt)
    await this.#schedule()
  }

  /** Moves a database's expiry later, to `expiresAt`, when it ends sooner: its owner came back. */
  async keep(expiresAt: number): Promise<void> {
    const expires = this.#meta('expires')
    if (this.#meta('deleted') === 1 || expires === undefined) return
    if (expiresAt > expires) {
      this.#setMeta('expires', expiresAt)
      await this.#schedule()
    }
  }

  /** Whether `create` has run. A database made before `made` was kept has only its expiry. */
  #made() {
    return this.#meta('made') === 1 || this.#meta('expires') !== undefined
  }

  /**
   * Readies the object to take a fork: whatever an earlier, failed fork left
   * is deleted, and it refuses statements until `finish` says the copy is
   * whole.
   */
  async prepareCopy(expiresAt?: number): Promise<void> {
    this.#mustNotBeDeleted()
    await this.ctx.storage.deleteAll()
    this.#setMeta('copying', 1)
    await this.create(expiresAt)
  }

  /** The fork's last batch has arrived: the database may open. */
  async finish(): Promise<void> {
    this.#mustBeCopying()
    this.#setMeta('copying', 0)
  }

  /**
   * Refuses a batch for a copy that is no longer under way: the expiry alarm
   * may have deleted the destination between two batches, and pages taken
   * after that would have no expiry left to delete them.
   */
  #mustBeCopying() {
    if (!this.#made() || this.#meta('copying') !== 1)
      throw new Error('This fork ended before its copy was whole.')
  }

  /** Deletes everything, for a fork that failed part way; a deleted object keeps its mark. */
  async discard(): Promise<void> {
    if (this.#meta('deleted') === 1) return
    await this.ctx.storage.deleteAll()
  }

  /**
   * Refuses to make a database in an object `destroy` has deleted. A delete can land between the
   * catalog taking a name and the object being made (a create or a fork that is still copying);
   * without this the make would go on, and store data no name leads to.
   */
  #mustNotBeDeleted() {
    if (this.#meta('deleted') === 1)
      throw new Error('This database was deleted while it was being made.')
  }

  /** A statement ran: an expiry kept after use moves to that long from now. */
  #used() {
    const kept = this.policy.keptAfterUseMs
    const expires = this.#meta('expires')
    if (kept === undefined || expires === undefined) return
    const next = Date.now() + kept
    if (next - expires >= RENEW_STEP_MS) this.#setMeta('expires', next)
  }

  async #schedule() {
    if (!this.#made()) return
    const expires = this.#meta('expires') ?? Number.POSITIVE_INFINITY
    const idle = this.#pg
      ? Date.now() + this.policy.idleMs
      : Number.POSITIVE_INFINITY
    const at = Math.min(expires, idle)
    if (Number.isFinite(at)) await this.ctx.storage.setAlarm(at)
    else await this.ctx.storage.deleteAlarm()
  }

  /** Refuses a database never made, deleted, or still receiving a fork. */
  #mustBeWhole() {
    if (!this.#made())
      throw new Error('This database was never made, or it has been deleted.')
    if (this.#meta('copying') === 1)
      throw new Error(
        'This database is still being forked. Try again in a moment.',
      )
  }

  async #open(): Promise<Start> {
    if (this.#pg) return 'running'
    this.#mustBeWhole()
    this.#opening ??= (async () => {
      const fs = new PagesFs(this.#store(), {
        quotaBytes: this.policy.storedBytes,
      })
      const made = !fs.initialized
      const pg = await asWorker(() =>
        PGlite.create({
          fs,
          wasmModule: pglite,
          fsBundle: new Blob([bundle]),
          initialMemory: this.policy.initialMemory,
        }),
      )
      installVector(pg)
      this.#pg = pg
      this.#fs = fs
      this.#backend = crypto.randomUUID()
      return made ? 'made' : 'woke'
    })().finally(() => {
      this.#opening = undefined
    })
    return this.#opening
  }

  /** Runs one or more statements, as psql's simple query does. */
  async run(text: string): Promise<Answer> {
    return this.#exclusive(() => this.#run(text))
  }

  async #run(text: string): Promise<Answer> {
    if (isCopyIn(text))
      return { ok: false, error: { message: COPY_IN_REFUSED, code: '0A000' } }
    if (new TextEncoder().encode(text).length > this.policy.statementBytes)
      return {
        ok: false,
        error: {
          message: `A statement may be ${this.policy.statementBytes} bytes.`,
        },
      }
    let start: Start | undefined
    try {
      start = await this.#open()
      const fs = this.#fs as PagesFs
      const results = await (this.#pg as PGlite).exec(text, {
        rowMode: 'array',
      })
      this.#used()
      await this.#schedule()
      return {
        ok: true,
        start,
        results: results.map((raw) => result(raw, this.policy.rowsShown)),
        ...fs.usage(),
      }
    } catch (error) {
      const failure = error as {
        message?: string
        code?: string
        position?: string
      }
      return {
        ok: false,
        start,
        error: {
          message: failure.message ?? String(error),
          code: failure.code,
          position: failure.position,
        },
      }
    }
  }

  /** Shuts Postgres down and drops it from memory; says what stays stored. */
  async sleep(): Promise<{ pages: number; bytes: number; was: boolean }> {
    return this.#exclusive(() => this.#sleep())
  }

  async #sleep(): Promise<{ pages: number; bytes: number; was: boolean }> {
    await this.#opening?.catch(() => undefined)
    const was = this.#pg !== undefined
    if (this.#pg) {
      await this.#pg.close()
      this.#fs?.flush()
      this.#pg = undefined
      this.#backend = undefined
    }
    this.#endWireSessions('The database slept; connect again.')
    const usage = new PagesFs(this.#store()).usage()
    this.#fs = undefined
    await this.#schedule()
    return { ...usage, was }
  }

  /** Copies this database into `child`, asleep, and says how much it copied. */
  async fork(
    child: DurableObjectStub<PostgresDatabase>,
    expiresAt?: number,
  ): Promise<{ pages: number; bytes: number }> {
    return this.#exclusive(() => this.#fork(child, expiresAt))
  }

  async #fork(
    child: DurableObjectStub<PostgresDatabase>,
    expiresAt?: number,
  ): Promise<{ pages: number; bytes: number }> {
    this.#mustBeWhole()
    await this.#sleep()
    await child.prepareCopy(expiresAt)
    const sql = this.ctx.storage.sql
    const nodes = sql.exec('SELECT * FROM pg_node').toArray()
    await child.receive({ nodes, pages: [] })
    let after = { path: '', n: -1 }
    let pages = 0
    let bytes = 0
    for (;;) {
      const batch = sql
        .exec(
          'SELECT path, n, data FROM pg_page WHERE (path, n) > (?, ?) ORDER BY path, n LIMIT ?',
          after.path,
          after.n,
          FORK_BATCH_PAGES,
        )
        .toArray()
        .map((row) => ({
          path: String(row.path),
          n: Number(row.n),
          data: row.data as ArrayBuffer,
        }))
      if (batch.length === 0) break
      await child.receive({ nodes: [], pages: batch })
      pages += batch.length
      for (const page of batch) bytes += page.data.byteLength
      after = batch[batch.length - 1]
    }
    await child.finish()
    return { pages, bytes }
  }

  /** Takes one batch of a fork. */
  async receive(batch: Batch): Promise<void> {
    this.#mustBeCopying()
    const store = this.#store()
    new PagesFs(store)
    this.ctx.storage.transactionSync(() => {
      for (const node of batch.nodes)
        store.exec(
          'INSERT OR REPLACE INTO pg_node (path, dir, mode, size, mtime) VALUES (?, ?, ?, ?, ?)',
          node.path,
          node.dir,
          node.mode,
          node.size,
          node.mtime,
        )
      for (const page of batch.pages)
        store.exec(
          'INSERT OR REPLACE INTO pg_page (path, n, data) VALUES (?, ?, ?)',
          page.path,
          page.n,
          page.data,
        )
    })
  }

  /**
   * The token a bridge connects with: this object's id, then a secret it
   * keeps. Made on first use; it ends when the database is deleted.
   */
  async wireToken(): Promise<string> {
    this.#mustBeWhole()
    return `${this.ctx.id.toString()}.${this.#secret(true)}`
  }

  #secret(make: boolean): string | undefined {
    const sql = this.ctx.storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS wire (secret TEXT NOT NULL)')
    const row = sql.exec('SELECT secret FROM wire').toArray()[0]
    if (row || !make) return row ? String(row.secret) : undefined
    const secret = [...crypto.getRandomValues(new Uint8Array(24))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    sql.exec('INSERT INTO wire VALUES (?)', secret)
    return secret
  }

  /** A bridge's WebSocket, once its token matches; hibernates between frames. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket')
      return new Response('A bridge connects with a WebSocket.', {
        status: 426,
      })
    const given = tokenOf(request)
    const secret = this.#secret(false)
    const offered = new TextEncoder().encode(
      given.ok ? (given.token.split('.')[1] ?? '') : '',
    )
    const kept = new TextEncoder().encode(secret ?? '')
    if (
      !secret ||
      offered.length !== kept.length ||
      !crypto.subtle.timingSafeEqual(offered, kept)
    )
      return new Response('No such database, or a wrong token.', {
        status: 403,
      })
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1])
    // Each bridge connection's prepared statements are its own (`Statements`).
    pair[1].serializeAttachment({
      prefix: `h${crypto.randomUUID().slice(0, 8)}_`,
    } satisfies Wire)
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { 'Sec-WebSocket-Protocol': PROTOCOL },
    })
  }

  /** One frame of a bridge's messages, answered in turn with every statement. */
  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string) {
    if (
      typeof message === 'string' ||
      message.byteLength > this.policy.wireFrameBytes
    ) {
      ws.close(
        1003,
        `The wire protocol comes in binary frames up to ${this.policy.wireFrameBytes} bytes.`,
      )
      return
    }
    await this.#exclusive(async () => {
      try {
        await this.#open()
        const kept = ws.deserializeAttachment() as Wire
        if (kept.backend && kept.backend !== this.#backend) {
          ws.close(1012, 'The database restarted; connect again.')
          return
        }
        if (!kept.backend)
          ws.serializeAttachment({
            backend: this.#backend,
            prefix: kept.prefix,
          } satisfies Wire)
        ws.send(
          await answer(
            this.#pg as PGlite,
            new Uint8Array(message),
            new Statements(kept.prefix),
          ),
        )
        this.#used()
        await this.#schedule()
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        ws.close(1011, reason.slice(0, 120))
      }
    })
  }

  /**
   * A bridge connection ended. Its statements stay under its own prefix, where nobody can
   * collide with them, until no connection is left: only then is no client in the middle of an
   * extended query whose unnamed statement or portal a cleanup would replace, and DEALLOCATE ALL
   * clears every connection's at once. Sleep clears them too.
   */
  async webSocketClose(ws: WebSocket) {
    const kept = ws.deserializeAttachment() as Wire
    await this.#exclusive(async () => {
      if (!this.#pg || !kept.backend || kept.backend !== this.#backend) return
      const open = this.ctx
        .getWebSockets()
        .filter((other) => other !== ws && other.readyState === WebSocket.OPEN)
      if (open.length === 0)
        await this.#pg.exec('DEALLOCATE ALL').catch(() => undefined)
    })
  }

  /** Closes every bridge's WebSocket: their backend is ending. */
  #endWireSessions(reason: string) {
    for (const ws of this.ctx.getWebSockets()) ws.close(1012, reason)
  }

  /** Whether Postgres is running here now, and what is stored. */
  async stats(): Promise<{ awake: boolean; pages: number; bytes: number }> {
    return {
      awake: this.#pg !== undefined,
      ...new PagesFs(this.#store()).usage(),
    }
  }

  async alarm(): Promise<void> {
    await this.#exclusive(() => this.#alarm())
  }

  /**
   * Deletes the database and everything it stored, now, and marks the object deleted for good:
   * one row, so a create or fork still under way cannot make it again (`#mustNotBeDeleted`). Each
   * generation of a name is its own object, so nothing needs the object afterwards.
   */
  async destroy(): Promise<void> {
    await this.#exclusive(async () => {
      await this.#end('The database was deleted.')
      this.#setMeta('deleted', 1)
    })
  }

  async #end(reason: string) {
    await this.#pg?.close().catch(() => undefined)
    this.#pg = undefined
    this.#fs = undefined
    this.#backend = undefined
    this.#endWireSessions(reason)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  async #alarm(): Promise<void> {
    const expires = this.#meta('expires')
    if (expires !== undefined && Date.now() >= expires) {
      await this.#end('The database has ended.')
      return
    }
    await this.#sleep()
  }
}
