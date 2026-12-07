// SPDX-License-Identifier: Apache-2.0
/** The regular files of an uncompressed tar: 512-byte headers, each file's bytes padded to 512. */
export function untar(tar: Uint8Array): Map<string, Uint8Array> {
  const text = new TextDecoder()
  const field = (at: number, length: number) =>
    text.decode(tar.subarray(at, at + length)).replace(/\0.*$/s, '')
  const files = new Map<string, Uint8Array>()
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = field(at, 100)
    if (!name) break
    const size = Number.parseInt(field(at + 124, 12), 8)
    const regular = ['0', ''].includes(field(at + 156, 1))
    if (regular) files.set(name, tar.subarray(at + 512, at + 512 + size))
    at += 512 + Math.ceil(size / 512) * 512
  }
  return files
}
