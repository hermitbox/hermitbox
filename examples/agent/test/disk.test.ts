/** Tests of the SQLite block device: reads, writes across chunks, the quota and generations. */
import { describe, expect, test } from 'bun:test'
import { CHUNK, SqlDisk, seedDisk } from '../src/linux/disk.ts'
import { memorySql } from './sql.ts'

const SIZE = 64 * CHUNK

function disk(quota = 64) {
  const sql = memorySql()
  const template = new Uint8Array(CHUNK).fill(7)
  seedDisk(sql, {
    size: SIZE,
    blockSize: CHUNK,
    indices: [2],
    block: () => template,
  })
  return { sql, disk: new SqlDisk(sql, quota, 'test') }
}

function read(d: SqlDisk, off: number, len: number): Uint8Array {
  const view = new Uint8Array(len)
  d.read(off, [view])
  return view
}

describe('SqlDisk', () => {
  test('reads the template and zeros elsewhere', () => {
    const { disk: d } = disk()
    expect(d.size).toBe(SIZE)
    expect(d.used()).toBe(1)
    expect(read(d, 2 * CHUNK, 4).every((b) => b === 7)).toBe(true)
    expect(read(d, 0, CHUNK).every((b) => b === 0)).toBe(true)
  })

  test('writes across chunk edges and reads them back', () => {
    const { disk: d } = disk()
    const data = Uint8Array.from(
      { length: CHUNK + 1024 },
      (_, i) => (i % 251) + 1,
    )
    d.write(CHUNK - 512, [data.subarray(0, 512), data.subarray(512)])
    expect(read(d, CHUNK - 512, data.length)).toEqual(data)
    expect(read(d, 0, CHUNK - 512).every((b) => b === 0)).toBe(true)
    expect(d.used()).toBe(3) // chunks 0 and 1, and 2 from the template
  })

  test('zeroing a chunk drops its row', () => {
    const { disk: d } = disk()
    d.writeZeroes(2 * CHUNK, CHUNK)
    expect(d.used()).toBe(0)
    expect(read(d, 2 * CHUNK, CHUNK).every((b) => b === 0)).toBe(true)
  })

  test('refuses a write past its quota', () => {
    const { disk: d } = disk(2)
    d.write(0, [new Uint8Array(CHUNK).fill(1)])
    expect(() => d.write(5 * CHUNK, [new Uint8Array(CHUNK).fill(1)])).toThrow(
      /full/,
    )
    d.write(0, [new Uint8Array(CHUNK).fill(2)])
    expect(d.used()).toBe(2)
  })

  test('a write after a seal starts a new generation, kept across instances', () => {
    const { sql, disk: d } = disk()
    const sealed = d.snapshotSeal().state
    expect(d.snapshotState()).toEqual(sealed)
    d.write(0, [new Uint8Array(512).fill(1)])
    const next = d.snapshotState()
    expect(next.gen).toBe(sealed.gen + 1)
    expect(new SqlDisk(sql, 64, 'test').snapshotState()).toEqual(next)
  })

  test('a seal holds for the next instance: its first write starts a generation', () => {
    const { sql, disk: d } = disk()
    const sealed = d.snapshotSeal().state
    const reopened = new SqlDisk(sql, 64, 'test')
    reopened.write(0, [new Uint8Array(512).fill(1)])
    expect(reopened.snapshotState().gen).toBe(sealed.gen + 1)
    reopened.write(512, [new Uint8Array(512).fill(1)])
    expect(new SqlDisk(sql, 64, 'test').snapshotState().gen).toBe(
      sealed.gen + 1,
    )
  })

  test('zeroing a large range drops whole rows and keeps the edges right', () => {
    const { disk: d } = disk()
    const ones = new Uint8Array(6 * CHUNK).fill(1)
    d.write(0, [ones])
    expect(d.used()).toBe(6)
    d.discard(CHUNK + 100, 3 * CHUNK)
    expect(read(d, CHUNK, 100).every((b) => b === 1)).toBe(true)
    expect(read(d, CHUNK + 100, 3 * CHUNK).every((b) => b === 0)).toBe(true)
    expect(read(d, 4 * CHUNK + 100, CHUNK - 100).every((b) => b === 1)).toBe(
      true,
    )
    expect(d.used()).toBe(4)
    d.writeZeroes(0, d.size)
    expect(d.used()).toBe(0)
  })
})
