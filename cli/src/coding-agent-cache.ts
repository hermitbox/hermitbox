// SPDX-License-Identifier: AGPL-3.0-only
/** A locally built recipe may reuse its immutable snapshot across CLI invocations. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { TemplateOptions } from 'hermitbox'
import { z } from 'zod'
import { createPrivateFile, readOwnedJson } from '../../deploy/private-file.ts'

// flock locks the inherited open file description. The CLI holds it until the build ends,
// including after the helper exits, and the kernel releases it if the CLI is interrupted.
function claim(path: string) {
  let fd: number | undefined
  try {
    fd = openSync(
      path,
      constants.O_CREAT |
        constants.O_RDWR |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    )
    const stat = fstatSync(fd)
    if (
      stat.isFile() &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077)
    ) {
      const lock = spawnSync('/usr/bin/flock', ['--nonblock', '3'], {
        env: {},
        stdio: ['ignore', 'ignore', 'ignore', fd],
      })
      if (lock.status === 0) return fd
    }
  } catch {
    // Another builder, a read-only cache or a platform without flock can still launch a sandbox.
  }
  if (fd !== undefined) closeSync(fd)
}

export function agentSnapshotCache(
  endpoint: string,
  project: string,
  plan: TemplateOptions,
) {
  const base = process.env.XDG_CACHE_HOME
  const directory = join(
    base && isAbsolute(base) ? base : join(homedir(), '.cache'),
    'hermitbox',
    'coding-agents',
  )
  const recipe = createHash('sha256')
    .update(JSON.stringify([endpoint, project, plan]))
    .digest('hex')
  const path = join(directory, `${recipe}.json`)
  const receipt = z.object({ recipe: z.literal(recipe), snapshot: z.uuid() })
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stat = lstatSync(directory)
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      return
  } catch {
    return
  }
  const lock = claim(`${path}.lock`)
  let snapshot: string | undefined
  try {
    snapshot = receipt.safeParse(readOwnedJson<unknown>(path)).data?.snapshot
  } catch {
    // An unreadable receipt requires a fresh build.
  }
  return {
    snapshot,
    writable: lock !== undefined,
    remember(id: string) {
      try {
        createPrivateFile(
          path,
          JSON.stringify(receipt.parse({ recipe, snapshot: id })),
          true,
        )
        return true
      } catch {
        return false
      }
    },
    close() {
      if (lock !== undefined) closeSync(lock)
    },
  }
}
