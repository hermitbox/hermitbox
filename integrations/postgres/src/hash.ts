// SPDX-License-Identifier: Apache-2.0
/** A module's key: its length and FNV-1a hash, cheap enough to take on every compile. */
export function bytesKey(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${bytes.length}:${hash.toString(16)}`
}
