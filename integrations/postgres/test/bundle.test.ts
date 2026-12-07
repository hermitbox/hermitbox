// SPDX-License-Identifier: Apache-2.0
import { expect, test } from 'bun:test'
import { MAIN_MODULE, pack, unpack } from '../src/bundle.ts'

const worker = {
  compatibility_date: '2026-11-01',
  durable_objects: { bindings: [{ name: 'DATABASE', class_name: 'Database' }] },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['Database'] }],
}

test('a packed bundle unpacks to the same Worker and modules', () => {
  const modules = [
    { name: MAIN_MODULE, type: 'application/javascript+module' },
    { name: 'a.wasm', type: 'application/wasm' },
  ].map((module, index) => {
    const bytes = new Uint8Array([index, 1, 2, 3])
    return { ...module, size: bytes.length, bytes }
  })
  const back = unpack(pack(worker, modules))
  expect(back.worker).toEqual(worker)
  expect(
    back.modules.map((module) => [module.name, [...module.bytes]]),
  ).toEqual(modules.map((module) => [module.name, [...module.bytes]]))
})

test('a cut or reordered bundle is refused', () => {
  const bytes = new Uint8Array([9])
  const packed = pack(worker, [
    { name: MAIN_MODULE, type: 'x', size: 1, bytes },
  ])
  expect(() => unpack(packed.subarray(0, packed.length - 1))).toThrow()
  expect(() =>
    unpack(pack(worker, [{ name: 'other.js', type: 'x', size: 1, bytes }])),
  ).toThrow('A damaged bundle')
})
