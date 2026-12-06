/**
 * A block device for unkernel kept in a Durable Object's SQLite database.
 *
 * The disk is cut into 4 KiB chunks, one row each; a chunk that was never
 * written, or was written with zeros, has no row and reads as zeros. Writes
 * are synchronous SQLite statements, so they are durable as soon as the
 * Durable Object's output gate opens, and a flush has nothing left to do.
 *
 * It is not a general block store: it keeps no cache, and it refuses a write
 * that would need more chunks than its quota, which the guest sees as an I/O
 * error (ENOSPC is not something a block device can say).
 */

/** What this disk needs of `ctx.storage.sql`. */
export interface Sql {
  exec(
    query: string,
    ...bindings: unknown[]
  ): Iterable<Record<string, unknown>> & {
    toArray(): Record<string, unknown>[]
  }
}

/** One chunk: a row in the `linux_blocks` table. */
export const CHUNK = 4096

const F_FLUSH = 1 << 1
const F_DISCARD = 1 << 2
const F_WRITE_ZEROES = 1 << 3

/** The schema the disk keeps its rows and its write generation in. */
export function createDiskTables(sql: Sql): void {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_blocks (i INTEGER PRIMARY KEY, data BLOB NOT NULL)',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_disk (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
  )
}

/** Writes a kwsparse template (the kernel's bundled data disk) as rows. */
export function seedDisk(
  sql: Sql,
  image: {
    size: number
    blockSize: number
    indices: number[]
    block(i: number): Uint8Array
  },
): void {
  if (image.blockSize !== CHUNK) {
    throw new Error(`template block size ${image.blockSize}, want ${CHUNK}`)
  }
  createDiskTables(sql)
  image.indices.forEach((index, n) => {
    const data = image.block(n)
    if (!isZero(data)) {
      sql.exec('INSERT OR REPLACE INTO linux_blocks VALUES (?, ?)', index, data)
    }
  })
  setValue(sql, 'size', image.size)
  setValue(sql, 'gen', 1)
}

function getValue(sql: Sql, key: string): number | undefined {
  const row = sql.exec('SELECT v FROM linux_disk WHERE k = ?', key).toArray()[0]
  return row === undefined ? undefined : Number(row.v)
}

function setValue(sql: Sql, key: string, value: number): void {
  sql.exec('INSERT OR REPLACE INTO linux_disk VALUES (?, ?)', key, value)
}

function isZero(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte !== 0) return false
  }
  return true
}

export class SqlDisk {
  readonly size: number
  readonly flags = F_FLUSH | F_DISCARD | F_WRITE_ZEROES
  readonly persistent = true
  #sql: Sql
  #quota: number
  #name: string
  #gen: number
  #sealed = false
  #flushes = 0
  #used: number

  /** `quota` is the most chunks the disk may hold; `name` identifies it in snapshots. */
  constructor(sql: Sql, quota: number, name: string) {
    this.#sql = sql
    this.#quota = quota
    this.#name = name
    const size = getValue(sql, 'size')
    if (size === undefined) throw new Error('the disk was never seeded')
    this.size = size
    this.#gen = getValue(sql, 'gen') ?? 1
    // A seal outlives this instance: the snapshot it was for is still stored.
    this.#sealed = getValue(sql, 'sealed') === 1
    const row = sql.exec('SELECT count(*) AS n FROM linux_blocks').toArray()[0]
    this.#used = Number(row?.n ?? 0)
  }

  /** Chunks the disk holds now. */
  used(): number {
    return this.#used
  }

  get quota(): number {
    return this.#quota
  }

  read(off: number, views: Uint8Array[]): void {
    for (const view of views) {
      this.#readRange(off, view)
      off += view.length
    }
  }

  write(off: number, views: Uint8Array[]): void {
    this.#touch()
    for (const view of views) {
      this.#writeRange(off, view)
      off += view.length
    }
  }

  flush(): void {
    this.#flushes++
  }

  discard(off: number, len: number): void {
    this.writeZeroes(off, len)
  }

  writeZeroes(off: number, len: number): void {
    this.#touch()
    if (off + len > this.size)
      throw new Error('zeroes past the end of the disk')
    // Whole chunks lose their rows; only the partial edges are written, so the
    // memory used doesn't grow with the range (a guest may zero gigabytes).
    const first = Math.ceil(off / CHUNK)
    const end = Math.floor((off + len) / CHUNK)
    if (first >= end) {
      this.#writeRange(off, new Uint8Array(len))
      return
    }
    if (off < first * CHUNK) {
      this.#writeRange(off, new Uint8Array(first * CHUNK - off))
    }
    const gone = this.#sql
      .exec(
        'SELECT count(*) AS n FROM linux_blocks WHERE i >= ? AND i < ?',
        first,
        end,
      )
      .toArray()[0]
    this.#sql.exec(
      'DELETE FROM linux_blocks WHERE i >= ? AND i < ?',
      first,
      end,
    )
    this.#used -= Number(gone?.n ?? 0)
    if (off + len > end * CHUNK) {
      this.#writeRange(end * CHUNK, new Uint8Array(off + len - end * CHUNK))
    }
  }

  get flushSeq(): number {
    return this.#flushes
  }

  whenFlushed(): Promise<void> {
    return Promise.resolve()
  }

  snapshotState(): { name: string; identity: string; gen: number } {
    return {
      name: this.#name,
      identity: `sqlite ${this.#name} size=${this.size}`,
      gen: this.#gen,
    }
  }

  snapshotSeal(): {
    state: { name: string; identity: string; gen: number }
    done: Promise<void>
  } {
    this.#sealed = true
    setValue(this.#sql, 'sealed', 1)
    return { state: this.snapshotState(), done: Promise.resolve() }
  }

  /** The first write after a seal starts a new generation. */
  #touch(): void {
    if (!this.#sealed) return
    this.#sealed = false
    this.#gen++
    setValue(this.#sql, 'gen', this.#gen)
    setValue(this.#sql, 'sealed', 0)
  }

  #chunk(index: number): Uint8Array | undefined {
    const row = this.#sql
      .exec('SELECT data FROM linux_blocks WHERE i = ?', index)
      .toArray()[0]
    if (row === undefined) return undefined
    return new Uint8Array(row.data as ArrayBuffer)
  }

  #readRange(off: number, view: Uint8Array): void {
    let done = 0
    while (done < view.length) {
      const at = off + done
      const index = Math.floor(at / CHUNK)
      const start = at % CHUNK
      const take = Math.min(CHUNK - start, view.length - done)
      const chunk = this.#chunk(index)
      const target = view.subarray(done, done + take)
      if (chunk === undefined) target.fill(0)
      else target.set(chunk.subarray(start, start + take))
      done += take
    }
  }

  #writeRange(off: number, view: Uint8Array): void {
    if (off + view.length > this.size)
      throw new Error('write past the end of the disk')
    let done = 0
    while (done < view.length) {
      const at = off + done
      const index = Math.floor(at / CHUNK)
      const start = at % CHUNK
      const take = Math.min(CHUNK - start, view.length - done)
      const source = view.subarray(done, done + take)
      const old = this.#chunk(index)
      let next: Uint8Array
      if (take === CHUNK) next = source
      else {
        next = old === undefined ? new Uint8Array(CHUNK) : old.slice()
        next.set(source, start)
      }
      if (isZero(next)) {
        if (old !== undefined) {
          this.#sql.exec('DELETE FROM linux_blocks WHERE i = ?', index)
          this.#used--
        }
      } else {
        if (old === undefined) {
          if (this.#used >= this.#quota) {
            throw new Error('the disk is full (its quota of chunks is used)')
          }
          this.#used++
        }
        this.#sql.exec(
          'INSERT OR REPLACE INTO linux_blocks VALUES (?, ?)',
          index,
          next,
        )
      }
      done += take
    }
  }
}
