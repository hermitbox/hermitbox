/**
 * The pages one browser keeps, in its Durable Object's SQLite: each visit's
 * address, time and outcome, and its screenshot as rows of at most
 * `limits.partBytes`. Past `limits.pagesKept` pages or `limits.storedBytes`
 * of screenshots, the oldest pages go.
 *
 * Not for the object's lifetime or the engine (browser.ts, engine.ts).
 */
import { limits } from './limits.ts'

/** The part of `ctx.storage.sql` used here, so tests can pass bun:sqlite. */
export interface Sql {
  exec(
    query: string,
    ...bindings: unknown[]
  ): Iterable<Record<string, unknown>> & {
    toArray(): Record<string, unknown>[]
    one(): Record<string, unknown>
  }
}

export interface Visit {
  i: number
  url: string
  at: number
  /** How long the page took, request to screenshot. */
  ms: number
  /** The screenshot's bytes, 0 for a page that failed. */
  bytes: number
  /** Why the page failed, or null. */
  error: string | null
}

export function createPageTables(sql: Sql): void {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS visits (i INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, at INTEGER NOT NULL, ms INTEGER NOT NULL, bytes INTEGER NOT NULL, error TEXT)',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS shots (visit INTEGER NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (visit, n))',
  )
  // When each page was loaded, dropped or not: the hourly cap counts these.
  sql.exec('CREATE TABLE IF NOT EXISTS loads (at INTEGER NOT NULL)')
}

/** Keeps a visit, and its screenshot when it has one; drops the oldest past the limits. */
export function keepVisit(
  sql: Sql,
  visit: Omit<Visit, 'i' | 'bytes'>,
  png: Uint8Array | null,
): Visit {
  const bytes = png?.byteLength ?? 0
  const i = Number(
    sql
      .exec(
        'INSERT INTO visits (url, at, ms, bytes, error) VALUES (?, ?, ?, ?, ?) RETURNING i',
        visit.url,
        visit.at,
        visit.ms,
        bytes,
        visit.error,
      )
      .one().i,
  )
  sql.exec('INSERT INTO loads VALUES (?)', visit.at)
  if (png)
    for (let n = 0, at = 0; at < png.byteLength; n++, at += limits.partBytes)
      sql.exec(
        'INSERT INTO shots VALUES (?, ?, ?)',
        i,
        n,
        png.slice(at, at + limits.partBytes),
      )
  prune(sql)
  return { i, bytes, ...visit }
}

/** Drops the oldest visits past `limits.pagesKept`, then past `limits.storedBytes`. */
function prune(sql: Sql): void {
  sql.exec(
    'DELETE FROM visits WHERE i NOT IN (SELECT i FROM visits ORDER BY i DESC LIMIT ?)',
    limits.pagesKept,
  )
  for (;;) {
    const total = Number(
      sql.exec('SELECT coalesce(sum(bytes), 0) AS n FROM visits').one().n,
    )
    if (total <= limits.storedBytes) break
    sql.exec('DELETE FROM visits WHERE i = (SELECT min(i) FROM visits)')
  }
  sql.exec('DELETE FROM shots WHERE visit NOT IN (SELECT i FROM visits)')
}

/** The kept visits, newest first. */
export function visits(sql: Sql): Visit[] {
  return sql
    .exec(
      'SELECT i, url, at, ms, bytes, error FROM visits ORDER BY i DESC',
    )
    .toArray()
    .map((row) => ({
      i: Number(row.i),
      url: String(row.url),
      at: Number(row.at),
      ms: Number(row.ms),
      bytes: Number(row.bytes),
      error: row.error === null ? null : String(row.error),
    }))
}

/** Visit `i`'s screenshot, or null when it has none or is no longer kept. */
export function shot(sql: Sql, i: number): Uint8Array | null {
  const parts = sql
    .exec('SELECT data FROM shots WHERE visit = ? ORDER BY n', i)
    .toArray()
    .map((row) => new Uint8Array(row.data as ArrayBuffer))
  if (parts.length === 0) return null
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

/** Pages loaded since `since`, kept or dropped since: for the hourly cap. */
export function loadedSince(sql: Sql, since: number): number {
  sql.exec('DELETE FROM loads WHERE at < ?', since)
  return Number(sql.exec('SELECT count(*) AS n FROM loads').one().n)
}
