/**
 * One machine: a Durable Object holding a Linux (linux/linux.ts) for one
 * sign-in, reached by the MCP tools over RPC.
 *
 * Every call names the sign-in it comes from, and a machine answers only
 * its own sign-in. It sleeps into SQLite `limits.idleMs` after its last
 * call, runs its kernel at most `limits.awakeMs` in all, and deletes itself
 * and every row it stored at its deadline (an alarm), which the gate moves
 * when its sign-in is used (`keep`). A fork is a machine
 * like any other, made from a snapshot's rows copied from its parent.
 *
 * Not for OAuth, the gate or the tools' shapes (worker.ts, gate.ts, server.ts).
 */
import { DurableObject } from 'cloudflare:workers'
import kernelModule from '../node_modules/unkernel/dist/unkernel.wasm'
import { limits } from './limits.ts'
import { Linux, type Wake } from './linux/linux.ts'
import type { PointRow, PointTable } from './linux/points.ts'

export interface MachineInfo {
  id: string
  name: string
  state: Linux['state']
  expiresAt: number
  awakeLeftMs: number
  snapshots: { id: string; at: number; bytes: number }[]
  /** The machine it was forked from, and the snapshot. */
  forkOf?: { machine: string; snapshot: string }
}

export class Machine extends DurableObject<object> {
  #linux: Linux | undefined

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS machine_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
    )
  }

  /** Makes this machine for sign-in `owner`; the Worker calls it once. */
  async create(options: {
    id: string
    name: string
    owner: string
    expiresAt: number
    forkOf?: { machine: string; snapshot: string }
  }): Promise<void> {
    if (this.#meta('owner') !== undefined)
      throw new Error('this machine exists')
    this.#setMeta('id', options.id)
    this.#setMeta('name', options.name)
    this.#setMeta('expiresAt', options.expiresAt)
    this.#setMeta('awakeUsed', 0)
    if (options.forkOf) this.#setMeta('forkOf', options.forkOf)
    // A fork's disk comes with the snapshot it is made from (adopt()).
    if (!options.forkOf) await this.#machine().create()
    await this.ctx.storage.setAlarm(options.expiresAt)
    // Stored last: a machine with an owner is a made one.
    this.#setMeta('owner', options.owner)
  }

  /** Moves the deadline to `expiresAt`, when that is later: its sign-in was used. */
  async keep(owner: string, expiresAt: number): Promise<void> {
    this.#check(owner)
    if (expiresAt <= Number(this.#meta('expiresAt'))) return
    this.#setMeta('expiresAt', expiresAt)
    // The alarm reads the deadline when it runs: one already set before it
    // finds the machine not yet due and sets itself again.
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(expiresAt)
  }

  info(owner: string): MachineInfo {
    this.#check(owner)
    return this.#info()
  }

  async run(owner: string, argv: string[]) {
    await this.#ready(owner)
    try {
      return await this.#machine().run(argv, {
        timeoutMs: limits.runTimeoutMs,
      })
    } finally {
      await this.#used()
    }
  }

  async read(owner: string, path: string): Promise<string> {
    await this.#ready(owner)
    try {
      return await this.#machine().files.read(path, limits.runTimeoutMs)
    } finally {
      await this.#used()
    }
  }

  async write(owner: string, path: string, text: string): Promise<void> {
    await this.#ready(owner)
    try {
      await this.#machine().files.write(path, text, limits.runTimeoutMs)
    } finally {
      await this.#used()
    }
  }

  async snapshot(owner: string): Promise<{ id: string; bytes: number }> {
    // Not woken first: an asleep machine's snapshot is copied from its rows.
    this.#check(owner)
    this.#within()
    const id = `snap-${random(6)}`
    try {
      return await this.#machine().snapshot(id, Date.now(), limits.snapshots)
    } finally {
      await this.#used()
    }
  }

  async rewind(owner: string, snapshot: string): Promise<void> {
    this.#check(owner)
    this.#within()
    await this.#machine().rewind(snapshot)
    await this.#used()
  }

  async sleep(owner: string): Promise<{ bytes: number } | null> {
    this.#check(owner)
    return this.#sleep()
  }

  async wake(owner: string): Promise<Wake> {
    await this.#ready(owner)
    await this.#used()
    return { how: 'running', evicted: false }
  }

  /** One page of snapshot `id`'s rows, for a fork. */
  snapshotRows(
    owner: string,
    id: string,
    table: PointTable,
    after: number,
  ): { rows: PointRow[]; last: number; done: boolean } {
    this.#check(owner)
    if (
      !this.#machine()
        .points()
        .some((p) => p.id === id)
    )
      throw new Error(`no snapshot ${id}`)
    return this.#machine().pointRows(id, table, after, limits.copyBytes)
  }

  /** On a new fork: adds rows of the snapshot it is made from. */
  putSnapshotRows(
    owner: string,
    id: string,
    table: PointTable,
    rows: PointRow[],
  ): void {
    this.#check(owner)
    this.#machine().putPointRows(id, table, rows)
  }

  /** On a new fork, once every row is here: becomes that snapshot. */
  async adopt(owner: string, id: string): Promise<void> {
    this.#check(owner)
    const linux = this.#machine()
    linux.finishPoint(id, Date.now())
    // Asleep at the snapshot until a tool uses it.
    await linux.rewind(id)
  }

  async alarm(): Promise<void> {
    const expiresAt = Number(this.#meta('expiresAt') ?? 0)
    if (Date.now() >= expiresAt) {
      await this.#linux?.stop()
      this.#linux = undefined
      await this.ctx.storage.deleteAll()
      return
    }
    const usedAt = Number(this.#meta('usedAt') ?? 0)
    if (Date.now() - usedAt >= limits.idleMs) await this.#sleep()
    else await this.ctx.storage.setAlarm(usedAt + limits.idleMs)
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(expiresAt)
  }

  #info(): MachineInfo {
    const linux = this.#machine()
    return {
      id: String(this.#meta('id')),
      name: String(this.#meta('name')),
      state: linux.state,
      expiresAt: Number(this.#meta('expiresAt')),
      awakeLeftMs: Math.max(0, limits.awakeMs - this.#awakeUsed()),
      snapshots: linux.points(),
      forkOf: this.#meta('forkOf') as MachineInfo['forkOf'],
    }
  }

  /** The caller's sign-in made this machine, and it hasn't expired. */
  #check(owner: string): void {
    const mine = this.#meta('owner')
    const expiresAt = Number(this.#meta('expiresAt') ?? 0)
    if (mine === undefined || mine !== owner || Date.now() >= expiresAt)
      throw new Error('no such machine')
  }

  /** Throws once the kernel has run its `limits.awakeMs`. */
  #within(): void {
    if (this.#awakeUsed() >= limits.awakeMs)
      throw new Error(
        `this machine has run its ${limits.awakeMs / 60_000} minutes; its files can still be read after a fork, or sign in again for a new one`,
      )
  }

  async #ready(owner: string): Promise<void> {
    this.#check(owner)
    this.#within()
    await this.#machine().wake()
  }

  /** Counts the kernel's running time from its own starts and stops. */
  #running(on: boolean): void {
    const since = this.#meta('awakeSince')
    if (on) {
      if (since === undefined) this.#setMeta('awakeSince', Date.now())
      return
    }
    if (typeof since !== 'number') return
    this.#setMeta('awakeUsed', this.#awakeUsed())
    this.ctx.storage.sql.exec("DELETE FROM machine_meta WHERE k = 'awakeSince'")
  }

  #awakeUsed(): number {
    const used = Number(this.#meta('awakeUsed') ?? 0)
    const since = this.#meta('awakeSince')
    return used + (typeof since === 'number' ? Date.now() - since : 0)
  }

  /** Notes a use, and has the alarm sleep the machine once it is idle. */
  async #used(): Promise<void> {
    const now = Date.now()
    this.#setMeta('usedAt', now)
    const expiresAt = Number(this.#meta('expiresAt'))
    await this.ctx.storage.setAlarm(Math.min(now + limits.idleMs, expiresAt))
    if (this.#awakeUsed() >= limits.awakeMs) await this.#sleep()
  }

  async #sleep(): Promise<{ bytes: number } | null> {
    return this.#machine().sleep()
  }

  #machine(): Linux {
    this.#linux ??= new Linux(this.ctx.storage.sql, {
      name: String(this.#meta('name')),
      kernel: kernelModule,
      memoryMiB: limits.memoryMiB,
      diskBytes: limits.diskBytes,
      admit: () => this.#within(),
      running: (on) => this.#running(on),
    })
    return this.#linux
  }

  #meta(key: string): unknown {
    const row = this.ctx.storage.sql
      .exec('SELECT v FROM machine_meta WHERE k = ?', key)
      .toArray()[0]
    return row ? JSON.parse(String(row.v)) : undefined
  }

  #setMeta(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO machine_meta VALUES (?, ?)',
      key,
      JSON.stringify(value),
    )
  }
}

/** `n` random bytes as hex. */
export function random(n: number): string {
  return [...crypto.getRandomValues(new Uint8Array(n))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}
