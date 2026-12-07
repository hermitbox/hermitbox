/** Tests that `drop()` gives up on a wake that never finishes, keeping the snapshot and freeing the machine. */
import { expect, mock, test } from 'bun:test'

let makes = 0
// Kernels to hand out, in order; when none is left, one that is never made.
const kernels: unknown[] = []
const real = await import('unkernel/web')
mock.module('unkernel/web', () => ({
  ...real,
  // A stand-in snapshot: these tests store and restore it, never run it.
  encodeSnapshot: () => new Uint8Array(4),
  decodeSnapshot: () => ({ version: 1 }),
  createKernel: () => {
    makes++
    const next = kernels.shift()
    if (next instanceof Promise) return next
    return next ? Promise.resolve(next) : new Promise(() => {})
  },
  bundledBoot: () => ({ initrd: new Uint8Array(0) }),
}))
mock.module('../src/linux/guest.ts', () => ({
  initramfs: () => new Uint8Array(0),
}))

const { Dropped, Linux } = await import('../src/linux/linux.ts')
const { memorySql } = await import('./sql.ts')
const { CHUNK, seedDisk } = await import('../src/linux/disk.ts')

test('a wake that never finishes is given up on, and the next one can start', async () => {
  const sql = memorySql()
  seedDisk(sql, {
    size: CHUNK,
    blockSize: CHUNK,
    indices: [],
    block: () => new Uint8Array(CHUNK),
  })
  const linux = new Linux(sql, {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096 * 16,
  })
  const first = linux.wake()
  await new Promise((done) => setTimeout(done, 5))
  await linux.drop(10)
  await expect(first).rejects.toBeInstanceOf(Dropped)
  const second = linux.wake()
  await new Promise((done) => setTimeout(done, 5))
  expect(makes).toBe(2)
  await linux.drop(10)
  await expect(second).rejects.toBeInstanceOf(Dropped)
  await linux.stop()
})

test('a snapshot that never finishes is given up on, stores nothing and frees the machine', async () => {
  const sql = memorySql()
  seedDisk(sql, {
    size: CHUNK,
    blockSize: CHUNK,
    indices: [],
    block: () => new Uint8Array(CHUNK),
  })
  const linux = new Linux(sql, {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096 * 16,
  })
  let commit: ((s: unknown) => void) | undefined
  let stopped = 0
  // A running kernel whose snapshot never settles, as a stuck one's.
  const vm = {
    snapshot: (o: { commit: (s: unknown) => void }) => {
      commit = o.commit
      return new Promise(() => {})
    },
    stop: async () => {
      stopped++
    },
  }
  kernels.push(vm)
  await linux.wake()
  const taking = linux.snapshot('p1', 1, 3)
  await new Promise((done) => setTimeout(done, 5))
  await linux.drop(10)
  await expect(taking).rejects.toBeInstanceOf(Dropped)
  expect(stopped).toBe(1)
  // Its late commit stores nothing.
  expect(() => commit?.({})).toThrow(Dropped)
  expect(linux.points()).toEqual([])
  await linux.stop()
})

test('a restore that fails after it was given up on keeps the snapshot and boots nothing', async () => {
  const sql = memorySql()
  seedDisk(sql, {
    size: CHUNK,
    blockSize: CHUNK,
    indices: [],
    block: () => new Uint8Array(CHUNK),
  })
  const linux = new Linux(sql, {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096 * 16,
  })
  // A machine asleep: a stored snapshot to restore.
  const vm = {
    snapshot: async (o: { commit: (s: unknown) => void }) => {
      o.commit({
        version: 1,
        memory: new Uint8Array(4096).fill(1),
        fingerprint: 'x',
      })
    },
    stop: async () => {},
  }
  kernels.push(vm)
  await linux.wake()
  await linux.sleep()
  let fail: (e: Error) => void = () => {}
  kernels.push(
    new Promise((_, reject) => {
      fail = reject
    }),
  )
  const before = makes
  const waking = linux.wake()
  await new Promise((done) => setTimeout(done, 5))
  await linux.drop(10)
  await expect(waking).rejects.toBeInstanceOf(Dropped)
  fail(new Error('restore failed late'))
  await new Promise((done) => setTimeout(done, 5))
  expect(makes).toBe(before + 1)
  expect(linux.usage().snapshotBytes).toBeGreaterThan(0)
  await linux.stop()
})

test('a rewind given up on while its kernel stops leaves the rows alone', async () => {
  const sql = memorySql()
  seedDisk(sql, {
    size: CHUNK,
    blockSize: CHUNK,
    indices: [],
    block: () => new Uint8Array(CHUNK),
  })
  const linux = new Linux(sql, {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096 * 16,
  })
  const asleep = {
    snapshot: async (o: { commit: (s: unknown) => void }) => {
      o.commit({ version: 1, memory: new Uint8Array(4096).fill(1) })
    },
    stop: async () => {},
  }
  kernels.push(asleep)
  await linux.wake()
  await linux.snapshot('p1', 1, 3)
  let stop: () => void = () => {}
  kernels.push({
    stop: () =>
      new Promise<void>((done) => {
        stop = done
      }),
  })
  await linux.wake()
  const rewinding = linux.rewind('p1')
  await new Promise((done) => setTimeout(done, 5))
  await linux.drop(10)
  await expect(rewinding).rejects.toBeInstanceOf(Dropped)
  // What the next kernel writes, which the old rewind must not replace.
  sql.exec('INSERT INTO linux_blocks VALUES (99, ?)', new Uint8Array([7]))
  stop()
  await new Promise((done) => setTimeout(done, 5))
  expect(
    sql.exec('SELECT i FROM linux_blocks WHERE i = 99').toArray().length,
  ).toBe(1)
  await linux.stop()
})

test('drop stops a stuck snapshot kernel even when a waiting wake makes another', async () => {
  const sql = memorySql()
  seedDisk(sql, {
    size: CHUNK,
    blockSize: CHUNK,
    indices: [],
    block: () => new Uint8Array(CHUNK),
  })
  const linux = new Linux(sql, {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096 * 16,
  })
  const stops: string[] = []
  kernels.push({
    snapshot: () => new Promise(() => {}),
    stop: async () => {
      stops.push('stuck')
    },
  })
  await linux.wake()
  const taking = linux.snapshot('p1', 1, 3)
  await new Promise((done) => setTimeout(done, 5))
  kernels.push({
    stop: async () => {
      stops.push('new')
    },
  })
  const waiting = linux.wake()
  await linux.drop(10)
  await expect(taking).rejects.toBeInstanceOf(Dropped)
  await waiting.catch(() => {})
  expect(stops).toContain('stuck')
  await linux.stop()
})
