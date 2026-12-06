/**
 * Rewind points: copies of a whole machine (its disk rows, the disk's
 * generation and a memory snapshot) kept in the same SQLite database, to go
 * back to or to copy into another machine.
 *
 * A point is taken inside unkernel's snapshot commit, while the guest is
 * paused, so the disk rows and the memory are from the same instant. Points
 * are copies, not deltas: each holds the disk's rows as they were. Not for
 * the machine's own sleep, which is snapshot.ts.
 */
import type { Sql } from './disk.ts'

/** The tables a point copies, and the columns each row has besides its point. */
export const POINT_TABLES = {
  linux_blocks: ['i', 'data'],
  linux_disk: ['k', 'v'],
  linux_snap_parts: ['i', 'data'],
  linux_snap_head: ['k', 'size', 'head'],
} as const

export type PointTable = keyof typeof POINT_TABLES
export type PointRow = (string | number | ArrayBuffer | null)[]

const copy = (table: PointTable) =>
  `linux_point_${table.slice('linux_'.length)}`

export function createPointTables(sql: Sql): void {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_points (p TEXT PRIMARY KEY, at INTEGER NOT NULL, bytes INTEGER NOT NULL)',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_point_blocks (p TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (p, i))',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_point_disk (p TEXT NOT NULL, k TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (p, k))',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_point_snap_parts (p TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (p, i))',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_point_snap_head (p TEXT NOT NULL, k INTEGER NOT NULL, size INTEGER NOT NULL, head BLOB NOT NULL, PRIMARY KEY (p, k))',
  )
}

/**
 * Copies the machine's current rows into point `p`. Call it right after the
 * snapshot was saved, in the same synchronous step, so nothing writes the
 * disk between the two.
 */
export function savePoint(sql: Sql, p: string, now: number): number {
  dropPoint(sql, p)
  for (const [table, columns] of Object.entries(POINT_TABLES)) {
    const list = columns.join(', ')
    sql.exec(
      `INSERT INTO ${copy(table as PointTable)} (p, ${list}) SELECT ?, ${list} FROM ${table}`,
      p,
    )
  }
  const bytes = pointBytes(sql, p)
  sql.exec('INSERT INTO linux_points VALUES (?, ?, ?)', p, now, bytes)
  return bytes
}

/** Replaces the machine's rows with point `p`'s. The kernel must be stopped. */
export function restorePoint(sql: Sql, p: string): void {
  if (!hasPoint(sql, p)) throw new Error(`no point ${p}`)
  for (const [table, columns] of Object.entries(POINT_TABLES)) {
    const list = columns.join(', ')
    sql.exec(`DELETE FROM ${table}`)
    sql.exec(
      `INSERT INTO ${table} (${list}) SELECT ${list} FROM ${copy(table as PointTable)} WHERE p = ?`,
      p,
    )
  }
}

export function hasPoint(sql: Sql, p: string): boolean {
  return (
    sql.exec('SELECT 1 FROM linux_points WHERE p = ?', p).toArray().length > 0
  )
}

export function listPoints(
  sql: Sql,
): { id: string; at: number; bytes: number }[] {
  return sql
    .exec('SELECT p, at, bytes FROM linux_points ORDER BY at')
    .toArray()
    .map((r) => ({ id: String(r.p), at: Number(r.at), bytes: Number(r.bytes) }))
}

export function dropPoint(sql: Sql, p: string): void {
  for (const table of Object.keys(POINT_TABLES)) {
    sql.exec(`DELETE FROM ${copy(table as PointTable)} WHERE p = ?`, p)
  }
  sql.exec('DELETE FROM linux_points WHERE p = ?', p)
}

/**
 * One page of point `p`'s rows of `table`, after row `after` (by rowid), at
 * most about `bytes` of data: how a point is copied into another machine.
 */
export function readPointRows(
  sql: Sql,
  p: string,
  table: PointTable,
  after: number,
  bytes: number,
): { rows: PointRow[]; last: number; done: boolean } {
  const list = POINT_TABLES[table].join(', ')
  const rows: PointRow[] = []
  let last = after
  let size = 0
  for (const row of sql.exec(
    `SELECT rowid AS r, ${list} FROM ${copy(table)} WHERE p = ? AND rowid > ? ORDER BY rowid`,
    p,
    after,
  )) {
    rows.push(POINT_TABLES[table].map((c) => row[c] as PointRow[number]))
    last = Number(row.r)
    for (const c of POINT_TABLES[table]) {
      const v = row[c]
      size += v instanceof ArrayBuffer ? v.byteLength : 8
    }
    if (size >= bytes) return { rows, last, done: false }
  }
  return { rows, last, done: true }
}

/** Adds rows read by `readPointRows` to point `p` here. */
export function writePointRows(
  sql: Sql,
  p: string,
  table: PointTable,
  rows: PointRow[],
): void {
  const columns = POINT_TABLES[table]
  const marks = columns.map(() => '?').join(', ')
  for (const row of rows) {
    sql.exec(
      `INSERT OR REPLACE INTO ${copy(table)} (p, ${columns.join(', ')}) VALUES (?, ${marks})`,
      p,
      ...row,
    )
  }
}

/** Records point `p` once all its rows were written here. */
export function finishPoint(sql: Sql, p: string, at: number): void {
  sql.exec(
    'INSERT OR REPLACE INTO linux_points VALUES (?, ?, ?)',
    p,
    at,
    pointBytes(sql, p),
  )
}

function pointBytes(sql: Sql, p: string): number {
  const row = sql
    .exec(
      `SELECT
        (SELECT coalesce(sum(length(data)), 0) FROM linux_point_blocks WHERE p = ?) +
        (SELECT coalesce(sum(length(data)), 0) FROM linux_point_snap_parts WHERE p = ?) AS n`,
      p,
      p,
    )
    .toArray()[0]
  return Number(row?.n ?? 0)
}
