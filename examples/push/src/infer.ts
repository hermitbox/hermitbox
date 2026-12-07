// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Which stack a pushed commit is, read by Hermitbox's own detection: the CLI's
 * `inferRepository`, the one `hermitbox template from <repo>` runs, unchanged.
 * It reads a checkout through Bun's file API, so in a Worker the commit's
 * files are written to the request's in-memory `/tmp` (`node:fs`) and `Bun`
 * is the small reader below over it. Under Bun itself the real one is used.
 *
 * It is not for building or starting the app: `preview.ts` does that in the
 * sandbox, with the plan this returns.
 */
import {
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import picomatch from 'picomatch'
import { parse as parseToml } from 'smol-toml'
import { inferRepository } from '../../../cli/src/repo-inference.ts'

export type Plan = Awaited<ReturnType<typeof inferRepository>>

/** Every regular file under `root`, as paths relative to it. */
function walk(root: string, at = root): string[] {
  const found: string[] = []
  for (const entry of readdirSync(at, { withFileTypes: true })) {
    const path = join(at, entry.name)
    if (entry.isDirectory()) found.push(...walk(root, path))
    else if (entry.isFile()) found.push(relative(root, path))
  }
  return found
}

/** The part of Bun's API `inferRepository` reads, over `node:fs`. */
export const reader = {
  file(path: string) {
    const size = () => {
      try {
        return statSync(path).size
      } catch {
        return 0
      }
    }
    return {
      get size() {
        return size()
      },
      async exists() {
        try {
          return statSync(path).isFile()
        } catch {
          return false
        }
      },
      text: () => readFile(path, 'utf8'),
    }
  },
  JSONC: { parse: (text: string) => parseJsonc(text) },
  TOML: { parse: (text: string) => parseToml(text) },
  Glob: class {
    constructor(private pattern: string) {}
    async *scan(root: string) {
      const match = picomatch(this.pattern)
      for (const path of walk(root)) if (match(path)) yield path
    }
  },
}

/** Writes `files` under a fresh directory of `/tmp` and infers their stack.
 * Throws the CLI's own message when it can't tell (no manifest, a custom
 * Dockerfile, a package manager it doesn't run). */
export async function inferPushed(
  files: Map<string, Uint8Array>,
): Promise<Plan> {
  const root = `/tmp/push-${crypto.randomUUID()}`
  try {
    mkdirSync(root, { recursive: true })
    for (const [path, bytes] of files) {
      const target = join(root, path)
      // Git's own paths never climb out, and one that does is not read.
      if (relative(root, target).startsWith('..')) continue
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
    }
    const global = globalThis as { Bun?: unknown }
    if (global.Bun === undefined) global.Bun = reader
    return await inferRepository(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
