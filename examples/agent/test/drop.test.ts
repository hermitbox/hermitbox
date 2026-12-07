/** Tests that `drop()` gives up on a wake that never finishes, keeping the snapshot and freeing the machine. */
import { expect, mock, test } from 'bun:test'

let makes = 0
mock.module('unkernel/web', () => ({
  ...require('unkernel/web'),
  createKernel: () => {
    makes++
    return new Promise(() => {})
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
