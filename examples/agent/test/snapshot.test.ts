import { expect, test } from 'bun:test'
import type { KernelSnapshot } from 'unkernel/web'
import {
  createSnapshotTables,
  loadSnapshot,
  saveSnapshot,
} from '../src/linux/snapshot.ts'
import { memorySql } from './sql.ts'

test('a snapshot comes back whole, with zero parts left unstored', () => {
  const sql = memorySql()
  createSnapshotTables(sql)
  expect(loadSnapshot(sql)).toBeUndefined()
  const memory = new Uint8Array(4 << 20)
  memory.fill(9, 100, 300)
  memory.fill(5, (3 << 20) + 17, (3 << 20) + 4000)
  const snapshot = {
    version: 1,
    fingerprint: 'test',
    memory64: false,
    memory,
    monotonicMs: 1234,
    consoleSize: (24 << 16) | 80,
    input: new Uint8Array([1, 2, 3]),
    disks: [{ name: 'box', identity: 'sqlite box', gen: 3 }],
    devices: {},
  } as unknown as KernelSnapshot
  const stored = saveSnapshot(sql, snapshot)
  expect(stored).toBeLessThan(3 << 20)
  const back = loadSnapshot(sql)
  expect(back?.memory).toEqual(memory)
  expect(back?.monotonicMs).toBe(1234)
  expect(back?.disks).toEqual(snapshot.disks)
  expect(back?.input).toEqual(snapshot.input)
})
