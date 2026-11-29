// SPDX-License-Identifier: AGPL-3.0-only
/** Bounded owner-only reads and atomic private file publication for the installed clients. */
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

export function readOwnedText(path: string): string | undefined {
  let fd: number
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = fstatSync(fd)
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > 64 * 1024
    )
      throw new Error('Managed records must be owner-only regular files')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}
export function readOwnedJson<T>(path: string): T | undefined {
  const text = readOwnedText(path)
  return text === undefined ? undefined : (JSON.parse(text) as T)
}
export function createPrivateFile(
  path: string,
  contents: string | Uint8Array,
  replace = false,
  mode = 0o600,
) {
  const temporary = `${path}.next-${randomUUID()}`
  const fd = openSync(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    mode,
  )
  let moved = false
  try {
    try {
      fchmodSync(fd, mode)
      writeFileSync(fd, contents)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (replace) {
      renameSync(temporary, path)
      moved = true
    } else linkSync(temporary, path)
  } finally {
    if (!moved) unlinkSync(temporary)
  }
  const directory = openSync(
    dirname(path),
    constants.O_RDONLY | constants.O_DIRECTORY,
  )
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}
