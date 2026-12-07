// SPDX-License-Identifier: Apache-2.0
/**
 * What PGlite needs to start inside workerd, and nothing else:
 *
 * - Workers forbid compiling WebAssembly at run time. Every module PGlite
 *   compiles (its libraries, its trampolines) ships compiled in
 *   `generated/modules.ts`, and `WebAssembly.Module` returns that one when
 *   asked to compile the same bytes. Bytes it doesn't know still go to the
 *   real constructor, which refuses them as before.
 * - PGlite's Emscripten loader takes workerd for Node when
 *   `process.versions.node` is set, and for a web worker otherwise, where it
 *   reads `self.location`. For the start alone, Node's marker is hidden and a
 *   placeholder location is given; the files it would look for are passed to
 *   it as modules.
 */
import { bytesKey } from './hash.ts'

export function installCompiled(compiled: Map<string, WebAssembly.Module>) {
  const Native = WebAssembly.Module
  if ((Native as { compiled?: true }).compiled) return
  const proxy = new Proxy(Native, {
    construct(target, [bytes]: [BufferSource]) {
      const view = ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes)
      const Compile = target as unknown as new (
        source: BufferSource,
      ) => WebAssembly.Module
      return compiled.get(bytesKey(view)) ?? new Compile(bytes)
    },
    get(target, key, receiver) {
      return key === 'compiled' ? true : Reflect.get(target, key, receiver)
    },
  })
  ;(WebAssembly as { Module: typeof WebAssembly.Module }).Module = proxy
}

type Shimmed = {
  process?: { versions?: { node?: string } }
  location?: { href: string }
}

/** Runs `start` with the loader seeing neither Node nor a missing location. */
export async function asWorker<T>(start: () => Promise<T>): Promise<T> {
  const global = globalThis as Shimmed
  const versions = global.process?.versions
  const node = versions?.node
  const placed = !global.location
  if (versions) delete versions.node
  if (placed) global.location = { href: 'https://pglite.invalid/' }
  try {
    return await start()
  } finally {
    if (versions && node !== undefined) versions.node = node
    if (placed) delete global.location
  }
}
