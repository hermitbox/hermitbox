// SPDX-License-Identifier: Apache-2.0
import { expect, test } from 'bun:test'
import { bytesKey } from '../src/hash.ts'
import { asWorker, installCompiled } from '../src/wasm.ts'

// The smallest module: the header alone.
const EMPTY = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])

test('compiling known bytes returns the shipped module; other bytes still compile', () => {
  const Native = WebAssembly.Module
  const compile = (bytes: Uint8Array<ArrayBuffer>) =>
    new (
      WebAssembly.Module as unknown as new (
        source: BufferSource,
      ) => WebAssembly.Module
    )(bytes)
  try {
    const shipped = compile(EMPTY)
    installCompiled(new Map([[bytesKey(EMPTY), shipped]]))
    expect(compile(EMPTY.slice())).toBe(shipped)
    const other = new Uint8Array([...EMPTY, 0, 1, 0])
    expect(compile(other)).not.toBe(shipped)
  } finally {
    WebAssembly.Module = Native
  }
})

test('the start sees no Node marker and a location, and both come back', async () => {
  const node = process.versions.node
  const seen = await asWorker(async () => ({
    node: process.versions.node,
    location: (globalThis as { location?: { href: string } }).location?.href,
  }))
  expect(seen.node).toBeUndefined()
  expect(seen.location).toBe('https://pglite.invalid/')
  expect(process.versions.node).toBe(node)
})
