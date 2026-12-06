/** Tests of the isolation check: this Linux gives "wasm-linux" and refuses stronger isolation, naming what it needs. */
import { expect, test } from 'bun:test'
import {
  checkIsolation,
  ISOLATION,
  IsolationRefused,
  Linux,
} from '../src/linux/linux.ts'
import { memorySql } from './sql.ts'

test('takes no isolation or its own', () => {
  expect(checkIsolation()).toBe(ISOLATION)
  expect(checkIsolation('wasm-linux')).toBe(ISOLATION)
})

test.each([
  ['vm', 'KVM'],
  ['gvisor', 'gVisor'],
  ['container', 'container runtime'],
  ['process', 'Hermitbox node'],
])('refuses %s, naming %s', (isolation, needed) => {
  expect(() => checkIsolation(isolation)).toThrow(IsolationRefused)
  expect(() => checkIsolation(isolation)).toThrow(needed)
})

test('refuses an unknown isolation', () => {
  expect(() => checkIsolation('strong')).toThrow('unknown')
})

test('a Linux asked for vm is refused before it stores anything', () => {
  const sql = memorySql()
  expect(
    () =>
      new Linux(sql, {
        name: 't',
        kernel: {} as WebAssembly.Module,
        memoryMiB: 64,
        diskBytes: 4096,
        isolation: 'vm',
      }),
  ).toThrow('KVM')
  expect(
    sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
  ).toEqual([])
})

test('a rewind to a missing snapshot is refused and changes nothing', async () => {
  const sql = memorySql()
  const linux = new Linux(sql, {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096,
  })
  await expect(linux.rewind('gone')).rejects.toThrow('no snapshot gone')
  expect(linux.state).toBe('off')
})

test('a stopped machine never wakes again', async () => {
  const linux = new Linux(memorySql(), {
    name: 't',
    kernel: {} as WebAssembly.Module,
    memoryMiB: 64,
    diskBytes: 4096,
  })
  await linux.stop()
  await expect(linux.wake()).rejects.toThrow('the machine was deleted')
  expect(linux.state).toBe('off')
})
