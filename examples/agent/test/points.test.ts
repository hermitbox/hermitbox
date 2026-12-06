/** Tests of rewind points: a copy of the machine's rows, put back whole, and copied page by page into another database. */
import { expect, test } from 'bun:test'
import { CHUNK, createDiskTables, seedDisk } from '../src/linux/disk.ts'
import {
  createPointTables,
  finishPoint,
  listPoints,
  POINT_TABLES,
  type PointTable,
  readPointRows,
  restorePoint,
  savePoint,
  writePointRows,
} from '../src/linux/points.ts'
import { createSnapshotTables } from '../src/linux/snapshot.ts'
import { memorySql } from './sql.ts'

function machine() {
  const sql = memorySql()
  createDiskTables(sql)
  createSnapshotTables(sql)
  createPointTables(sql)
  seedDisk(sql, {
    size: 64 * CHUNK,
    blockSize: CHUNK,
    indices: [1, 2],
    block: (n) => new Uint8Array(CHUNK).fill(n + 1),
  })
  sql.exec('INSERT INTO linux_snap_head VALUES (0, 8, ?)', new Uint8Array(3))
  sql.exec(
    'INSERT INTO linux_snap_parts VALUES (0, ?)',
    new Uint8Array(8).fill(9),
  )
  return sql
}

const rows = (sql: ReturnType<typeof memorySql>, table: string) =>
  sql.exec(`SELECT * FROM ${table} ORDER BY 1`).toArray()

test('a rewind puts back every row the point saw', () => {
  const sql = machine()
  const before = Object.keys(POINT_TABLES).map((t) => rows(sql, t))
  savePoint(sql, 'p1', 5)
  sql.exec('DELETE FROM linux_blocks WHERE i = 1')
  sql.exec(
    'INSERT INTO linux_blocks VALUES (7, ?)',
    new Uint8Array(CHUNK).fill(4),
  )
  sql.exec("UPDATE linux_disk SET v = 9 WHERE k = 'gen'")
  sql.exec('DELETE FROM linux_snap_parts')
  restorePoint(sql, 'p1')
  expect(Object.keys(POINT_TABLES).map((t) => rows(sql, t))).toEqual(before)
  expect(listPoints(sql)).toEqual([{ id: 'p1', at: 5, bytes: 2 * CHUNK + 8 }])
})

test('a point copied in small pages is whole in the other database', () => {
  const from = machine()
  savePoint(from, 'p1', 5)
  const to = memorySql()
  createDiskTables(to)
  createSnapshotTables(to)
  createPointTables(to)
  for (const table of Object.keys(POINT_TABLES) as PointTable[]) {
    let after = 0
    for (;;) {
      const page = readPointRows(from, 'p1', table, after, 1)
      writePointRows(to, 'p1', table, page.rows)
      after = page.last
      if (page.done) break
    }
  }
  finishPoint(to, 'p1', 5)
  restorePoint(to, 'p1')
  for (const table of Object.keys(POINT_TABLES))
    expect(rows(to, table)).toEqual(rows(from, table))
  expect(listPoints(to)).toEqual(listPoints(from))
})
