// SPDX-License-Identifier: Apache-2.0
/**
 * A Postgres data directory kept in a Durable Object's SQLite database: one
 * row per file or directory (`pg_node`) and each file's bytes as 8 KiB pages
 * (`pg_page`), Postgres's own page size. PGlite calls these methods
 * synchronously, which the object's SQLite allows.
 *
 * A write lands in memory as a dirty page; `flush` writes every dirty page in
 * one transaction. PGlite syncs after each statement it runs, so a statement's
 * pages are in SQLite before its answer leaves the object, and the object's
 * output gate holds the answer until they are durable. A page of zeros is
 * never stored, since a missing page reads as zeros: Postgres zero-fills each
 * new WAL segment, and this keeps those out of storage.
 *
 * Files outside `pg_wal` may hold at most `quotaBytes` together. A write that
 * would grow them past that fails with ENOSPC, which Postgres reports as a
 * recoverable error ("could not extend file"); dropping or truncating a table
 * makes room again.
 *
 * It is not a general file system: no links, no permissions checks, one
 * process. It holds what Postgres needs and nothing more.
 */
import {
  BaseFilesystem,
  ERRNO_CODES,
  type FsStats,
} from '@electric-sql/pglite/basefs'

/** Postgres's block size, and so the size of every stored page. */
export const PAGE_BYTES = 8192
const DIR = 0o040000
const FILE = 0o100000

/** What this file system needs of `ctx.storage`. */
export interface Store {
  exec(
    query: string,
    ...bindings: unknown[]
  ): Iterable<Record<string, unknown>> & {
    toArray(): Record<string, unknown>[]
  }
  /** Runs `body` as one transaction. */
  transaction(body: () => void): void
}

/** The tables a database keeps its files in. */
export function createPageTables(store: Store) {
  store.exec(
    'CREATE TABLE IF NOT EXISTS pg_node (path TEXT PRIMARY KEY, dir INTEGER NOT NULL, mode INTEGER NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL)',
  )
  store.exec(
    'CREATE TABLE IF NOT EXISTS pg_page (path TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, n)) WITHOUT ROWID',
  )
}

/**
 * "No space left on device" in Emscripten's errno numbering, which PGlite's
 * `ERRNO_CODES` doesn't carry; the number is from the ERRNO_CODES table in
 * PGlite 0.3.15's own Emscripten runtime (dist/index.js).
 */
const ENOSPC = 51

const ERRNO = { ...ERRNO_CODES, ENOSPC }

class FsError extends Error {
  readonly code: number

  constructor(code: keyof typeof ERRNO, path: string) {
    super(`${code}: ${path}`)
    this.code = ERRNO[code]
  }
}

type Node = { dir: boolean; mode: number; size: number; mtime: number }

/** Postgres's write-ahead log, which recycles its segments: not counted in the quota. */
const WAL = '/pg_wal/'

const counted = (path: string, node: Node) => !node.dir && !path.startsWith(WAL)

/** A path as one key: rooted, no empty or trailing parts. */
export function clean(path: string) {
  return `/${path.split('/').filter(Boolean).join('/')}`
}

function parentOf(path: string) {
  return path.slice(0, path.lastIndexOf('/')) || '/'
}

function isZero(bytes: Uint8Array) {
  for (const byte of bytes) if (byte !== 0) return false
  return true
}

export class PagesFs extends BaseFilesystem {
  readonly #store: Store
  readonly #nodes = new Map<string, Node>()
  readonly #dirty = new Map<string, Map<number, Uint8Array>>()
  readonly #fds = new Map<number, string>()
  readonly #quota: number
  #nextFd = 3
  /** Bytes in files the quota counts. */
  #used = 0

  constructor(store: Store, { quotaBytes = Number.POSITIVE_INFINITY } = {}) {
    super('/', { debug: false })
    this.#store = store
    this.#quota = quotaBytes
    createPageTables(store)
    for (const row of store.exec(
      'SELECT path, dir, mode, size, mtime FROM pg_node',
    ))
      this.#keep(String(row.path), {
        dir: Number(row.dir) === 1,
        mode: Number(row.mode),
        size: Number(row.size),
        mtime: Number(row.mtime),
      })
    if (!this.#nodes.has('/'))
      this.#put('/', { dir: true, mode: DIR | 0o700, size: 0, mtime: 0 })
  }

  /** Whether a data directory was made here before. */
  get initialized() {
    return this.#nodes.has('/PG_VERSION')
  }

  /** Stored pages and their bytes. */
  usage() {
    const row = this.#store
      .exec(
        'SELECT count(*) AS pages, coalesce(sum(length(data)), 0) AS bytes FROM pg_page',
      )
      .toArray()[0]
    return { pages: Number(row?.pages ?? 0), bytes: Number(row?.bytes ?? 0) }
  }

  async syncToFs() {
    this.flush()
  }

  /** Writes every dirty page in one transaction. */
  flush() {
    if (this.#dirty.size === 0) return
    this.#store.transaction(() => {
      for (const [path, pages] of this.#dirty)
        for (const [n, data] of pages) {
          if (isZero(data))
            this.#store.exec(
              'DELETE FROM pg_page WHERE path = ? AND n = ?',
              path,
              n,
            )
          else
            this.#store.exec(
              'INSERT OR REPLACE INTO pg_page (path, n, data) VALUES (?, ?, ?)',
              path,
              n,
              data,
            )
        }
    })
    this.#dirty.clear()
  }

  /** Holds a node in memory, keeping the quota's count. */
  #keep(path: string, node: Node) {
    this.#drop(path)
    this.#nodes.set(path, node)
    if (counted(path, node)) this.#used += node.size
  }

  #drop(path: string) {
    const old = this.#nodes.get(path)
    if (old && counted(path, old)) this.#used -= old.size
    this.#nodes.delete(path)
  }

  /** Bytes the quota counts now. */
  get used() {
    return this.#used
  }

  #put(path: string, node: Node) {
    this.#keep(path, node)
    this.#store.exec(
      'INSERT OR REPLACE INTO pg_node (path, dir, mode, size, mtime) VALUES (?, ?, ?, ?, ?)',
      path,
      node.dir ? 1 : 0,
      node.mode,
      node.size,
      node.mtime,
    )
  }

  #forget(path: string) {
    this.#drop(path)
    this.#dirty.delete(path)
    this.#store.exec('DELETE FROM pg_node WHERE path = ?', path)
    this.#store.exec('DELETE FROM pg_page WHERE path = ?', path)
  }

  #node(path: string) {
    const node = this.#nodes.get(clean(path))
    if (!node) throw new FsError('ENOENT', path)
    return node
  }

  #dir(path: string) {
    const node = this.#node(path)
    if (!node.dir) throw new FsError('ENOTDIR', path)
    return node
  }

  #fdPath(fd: number) {
    const path = this.#fds.get(fd)
    if (path === undefined) throw new FsError('EBADF', String(fd))
    return path
  }

  #page(path: string, n: number): Uint8Array | undefined {
    const dirty = this.#dirty.get(path)?.get(n)
    if (dirty) return dirty
    const row = this.#store
      .exec('SELECT data FROM pg_page WHERE path = ? AND n = ?', path, n)
      .toArray()[0]
    return row ? new Uint8Array(row.data as ArrayBuffer) : undefined
  }

  #setPage(path: string, n: number, data: Uint8Array) {
    let pages = this.#dirty.get(path)
    if (!pages) {
      pages = new Map()
      this.#dirty.set(path, pages)
    }
    pages.set(n, data)
  }

  #stats(node: Node): FsStats {
    return {
      dev: 0,
      ino: 0,
      mode: node.mode,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      size: node.size,
      blksize: PAGE_BYTES,
      blocks: Math.ceil(node.size / PAGE_BYTES),
      atime: node.mtime,
      mtime: node.mtime,
      ctime: node.mtime,
    }
  }

  chmod(path: string, mode: number) {
    const node = this.#node(path)
    this.#put(clean(path), {
      ...node,
      mode: (node.mode & ~0o7777) | (mode & 0o7777),
    })
  }

  close(fd: number) {
    this.#fdPath(fd)
    this.#fds.delete(fd)
  }

  fstat(fd: number) {
    return this.#stats(this.#node(this.#fdPath(fd)))
  }

  lstat(path: string) {
    return this.#stats(this.#node(path))
  }

  mkdir(path: string, options?: { recursive?: boolean; mode?: number }) {
    const target = clean(path)
    if (this.#nodes.has(target)) {
      if (options?.recursive) return
      throw new FsError('EEXIST', path)
    }
    if (!this.#nodes.has(parentOf(target))) {
      if (!options?.recursive) throw new FsError('ENOENT', path)
      this.mkdir(parentOf(target), options)
    }
    this.#dir(parentOf(target))
    this.#put(target, {
      dir: true,
      mode: DIR | (options?.mode ?? 0o700),
      size: 0,
      mtime: Date.now(),
    })
  }

  open(path: string, flags = 'r', mode?: number) {
    const target = clean(path)
    const node = this.#nodes.get(target)
    if (!node) {
      if (!/[wa+]/.test(flags)) throw new FsError('ENOENT', path)
      this.#dir(parentOf(target))
      this.#put(target, {
        dir: false,
        mode: FILE | (mode ?? 0o600),
        size: 0,
        mtime: Date.now(),
      })
    } else if (node.dir) throw new FsError('EISDIR', path)
    else if (flags.startsWith('w')) this.truncate(target, 0)
    const fd = this.#nextFd++
    this.#fds.set(fd, target)
    return fd
  }

  readdir(path: string) {
    const target = clean(path)
    this.#dir(target)
    const prefix = target === '/' ? '/' : `${target}/`
    const names: string[] = []
    for (const key of this.#nodes.keys()) {
      const rest = key.slice(prefix.length)
      if (key.startsWith(prefix) && rest && !rest.includes('/'))
        names.push(rest)
    }
    return names
  }

  read(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) {
    const path = this.#fdPath(fd)
    const end = Math.min(this.#node(path).size, position + length)
    let done = 0
    for (let at = position; at < end; ) {
      const n = Math.floor(at / PAGE_BYTES)
      const within = at % PAGE_BYTES
      const take = Math.min(PAGE_BYTES - within, end - at)
      const page = this.#page(path, n)
      if (page) buffer.set(page.subarray(within, within + take), offset + done)
      else buffer.fill(0, offset + done, offset + done + take)
      at += take
      done += take
    }
    return done
  }

  write(
    fd: number,
    data: Uint8Array | ArrayBuffer,
    offset: number,
    length: number,
    position: number,
  ) {
    // PGlite passes reads a typed array and writes the heap's ArrayBuffer.
    const buffer = data instanceof Uint8Array ? data : new Uint8Array(data)
    const path = this.#fdPath(fd)
    const node = this.#node(path)
    const grows = position + length - node.size
    if (grows > 0 && counted(path, node) && this.#used + grows > this.#quota)
      throw new FsError('ENOSPC', path)
    let done = 0
    for (let at = position; done < length; ) {
      const n = Math.floor(at / PAGE_BYTES)
      const within = at % PAGE_BYTES
      const take = Math.min(PAGE_BYTES - within, length - done)
      const page = new Uint8Array(PAGE_BYTES)
      const old = this.#page(path, n)
      if (old) page.set(old)
      page.set(buffer.subarray(offset + done, offset + done + take), within)
      this.#setPage(path, n, page)
      at += take
      done += take
    }
    const size = Math.max(node.size, position + length)
    if (size !== node.size) this.#put(path, { ...node, size })
    return done
  }

  rename(oldPath: string, newPath: string) {
    const from = clean(oldPath)
    const to = clean(newPath)
    if (from === to) return
    this.flush()
    this.#node(from)
    const existing = this.#nodes.get(to)
    if (existing?.dir) this.rmdir(to)
    else if (existing) this.unlink(to)
    const moved = [...this.#nodes.entries()].filter(
      ([key]) => key === from || key.startsWith(`${from}/`),
    )
    for (const [key, node] of moved) {
      const next = to + key.slice(from.length)
      this.#drop(key)
      this.#store.exec('DELETE FROM pg_node WHERE path = ?', key)
      this.#put(next, node)
      this.#store.exec('UPDATE pg_page SET path = ? WHERE path = ?', next, key)
    }
    for (const [fd, path] of this.#fds)
      if (path === from || path.startsWith(`${from}/`))
        this.#fds.set(fd, to + path.slice(from.length))
  }

  rmdir(path: string) {
    const target = clean(path)
    this.#dir(target)
    if (this.readdir(target).length) throw new FsError('ENOTEMPTY', path)
    this.#forget(target)
  }

  truncate(path: string, length: number) {
    const target = clean(path)
    const node = this.#node(target)
    if (length < node.size) {
      const kept = Math.ceil(length / PAGE_BYTES)
      this.#store.exec(
        'DELETE FROM pg_page WHERE path = ? AND n >= ?',
        target,
        kept,
      )
      const pages = this.#dirty.get(target)
      if (pages) for (const n of pages.keys()) if (n >= kept) pages.delete(n)
      const tail = length % PAGE_BYTES
      const last = tail ? this.#page(target, kept - 1) : undefined
      if (last) {
        const cut = new Uint8Array(PAGE_BYTES)
        cut.set(last.subarray(0, tail))
        this.#setPage(target, kept - 1, cut)
      }
    }
    this.#put(target, { ...node, size: length, mtime: Date.now() })
  }

  unlink(path: string) {
    const target = clean(path)
    if (this.#node(target).dir) throw new FsError('EISDIR', path)
    this.#forget(target)
  }

  utimes(path: string, _atime: number, mtime: number) {
    this.#put(clean(path), { ...this.#node(path), mtime })
  }

  writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { mode?: number },
  ) {
    const bytes =
      typeof data === 'string' ? new TextEncoder().encode(data) : data
    const fd = this.open(path, 'w', options?.mode)
    try {
      this.write(fd, bytes, 0, bytes.length, 0)
    } finally {
      this.close(fd)
    }
  }
}
