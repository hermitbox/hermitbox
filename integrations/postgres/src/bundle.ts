// SPDX-License-Identifier: Apache-2.0
/**
 * The packed form of the hermitbox-db Worker (`scripts/bundle.ts` writes it,
 * `hermitbox db link cloudflare` reads it): a little-endian u32 with the
 * header's length, the header (JSON: what `worker/wrangler.toml` says of the
 * Worker, and each module's name, content type and size, the main module
 * first), then each module's bytes in that order. Not a general archive
 * format.
 */

/** The module wrangler emits for `worker/index.ts`, and the Worker's `main_module`. */
export const MAIN_MODULE = 'index.js'

export type BundleModule = { name: string; type: string; size: number }

/** What `worker/wrangler.toml` says of the Worker, which its upload repeats. */
export type BundleWorker = {
  compatibility_date: string
  durable_objects: { bindings: { name: string; class_name: string }[] }
  migrations: { tag: string; new_sqlite_classes?: string[] }[]
}

export type BundleHeader = { worker: BundleWorker; modules: BundleModule[] }

const HEADER_LENGTH_BYTES = 4

export function pack(
  worker: BundleWorker,
  modules: (BundleModule & { bytes: Uint8Array })[],
) {
  const header = new TextEncoder().encode(
    JSON.stringify({
      worker,
      modules: modules.map(({ name, type, size }) => ({ name, type, size })),
    } satisfies BundleHeader),
  )
  const total =
    HEADER_LENGTH_BYTES +
    header.length +
    modules.reduce((sum, module) => sum + module.size, 0)
  const out = new Uint8Array(total)
  new DataView(out.buffer).setUint32(0, header.length, true)
  out.set(header, HEADER_LENGTH_BYTES)
  let at = HEADER_LENGTH_BYTES + header.length
  for (const module of modules) {
    out.set(module.bytes, at)
    at += module.size
  }
  return out
}

export function unpack(packed: Uint8Array) {
  const view = new DataView(packed.buffer, packed.byteOffset, packed.length)
  if (packed.length < HEADER_LENGTH_BYTES) throw new Error('Not a bundle')
  const length = view.getUint32(0, true)
  const header = JSON.parse(
    new TextDecoder().decode(
      packed.subarray(HEADER_LENGTH_BYTES, HEADER_LENGTH_BYTES + length),
    ),
  ) as BundleHeader
  let at = HEADER_LENGTH_BYTES + length
  const modules = header.modules.map((module) => {
    const bytes = packed.subarray(at, at + module.size)
    at += module.size
    return { ...module, bytes }
  })
  if (at !== packed.length || modules[0]?.name !== MAIN_MODULE)
    throw new Error('A damaged bundle')
  return { worker: header.worker, modules }
}
