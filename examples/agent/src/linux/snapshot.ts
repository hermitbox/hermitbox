/**
 * Keeps an unkernel snapshot in a Durable Object's SQLite database.
 *
 * A snapshot is the guest's whole memory plus a few host values. The memory
 * is stored in 1 MiB rows, and a row that is all zeros (free pages) is not
 * stored at all; the rest of the snapshot is stored once, encoded by
 * unkernel itself with an empty memory. SQLite rows hold at most 2 MB, which
 * is why the memory is cut up.
 */
import {
  decodeSnapshot,
  encodeSnapshot,
  type KernelSnapshot,
} from 'unkernel/web'
import type { Sql } from './disk.ts'

const PART = 1 << 20

export function createSnapshotTables(sql: Sql): void {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_snap_parts (i INTEGER PRIMARY KEY, data BLOB NOT NULL)',
  )
  sql.exec(
    'CREATE TABLE IF NOT EXISTS linux_snap_head (k INTEGER PRIMARY KEY, size INTEGER NOT NULL, head BLOB NOT NULL)',
  )
}

function isZero(bytes: Uint8Array): boolean {
  const words = new Uint32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.length >> 2,
  )
  for (const word of words) {
    if (word !== 0) return false
  }
  return true
}

/** Stores a snapshot in place of the one before; returns the bytes written. */
export function saveSnapshot(sql: Sql, snapshot: KernelSnapshot): number {
  dropSnapshot(sql)
  const memory = snapshot.memory
  const head = encodeSnapshot({ ...snapshot, memory: new Uint8Array(0) })
  let stored = head.length
  for (let at = 0, i = 0; at < memory.length; at += PART, i++) {
    const part = memory.subarray(at, Math.min(at + PART, memory.length))
    if (isZero(part)) continue
    sql.exec('INSERT INTO linux_snap_parts VALUES (?, ?)', i, part)
    stored += part.length
  }
  sql.exec('INSERT INTO linux_snap_head VALUES (0, ?, ?)', memory.length, head)
  return stored
}

/** The stored snapshot, or undefined when there is none. */
export function loadSnapshot(sql: Sql): KernelSnapshot | undefined {
  const row = sql
    .exec('SELECT size, head FROM linux_snap_head WHERE k = 0')
    .toArray()[0]
  if (row === undefined) return undefined
  const snapshot = decodeSnapshot(new Uint8Array(row.head as ArrayBuffer))
  const memory = new Uint8Array(Number(row.size))
  // One row at a time: the isolate has 128 MB, and the guest's memory is in it twice already.
  for (const part of sql.exec('SELECT i, data FROM linux_snap_parts')) {
    memory.set(new Uint8Array(part.data as ArrayBuffer), Number(part.i) * PART)
  }
  return { ...snapshot, memory }
}

export function dropSnapshot(sql: Sql): void {
  sql.exec('DELETE FROM linux_snap_parts')
  sql.exec('DELETE FROM linux_snap_head')
}
