// SPDX-License-Identifier: Apache-2.0
/**
 * Builds the hermitbox-db Worker (`worker/`) into one file the CLI carries,
 * `generated/hermitbox-db.bundle`, for `hermitbox db link cloudflare` to
 * upload through Cloudflare's API. Wrangler bundles it (`deploy --dry-run
 * --outdir`, the same build `wrangler deploy` uploads) after `assets.ts` has
 * prepared PGlite's files; this script then packs wrangler's output: a
 * little-endian u32 with the header's length, the header (JSON: each module's
 * name, content type and size, the main module first), then each module's
 * bytes in that order. `src/bundle.ts` reads it back.
 *
 * Not for deploying: it uploads nothing.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type BundleModule,
  type BundleWorker,
  MAIN_MODULE,
  pack,
} from '../src/bundle.ts'
import config from '../worker/wrangler.toml'

const root = join(import.meta.dir, '..')
const out = join(root, 'generated', 'upload')

/** Cloudflare's content type for each kind of module wrangler emits. */
const TYPES: Record<string, string> = {
  '.js': 'application/javascript+module',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
}

function run(command: string, args: string[], cwd: string) {
  const done = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (done.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed (${done.status})`)
}

run('bun', ['scripts/assets.ts'], root)
rmSync(out, { recursive: true, force: true })
run(
  'bun',
  [
    'x',
    'wrangler',
    'deploy',
    '--dry-run',
    '--outdir',
    out,
    '--config',
    'worker/wrangler.toml',
  ],
  root,
)

// Wrangler also writes a README and source maps, which are not modules.
const names = readdirSync(out).filter((name) =>
  Object.keys(TYPES).some((suffix) => name.endsWith(suffix)),
)
if (!names.includes(MAIN_MODULE))
  throw new Error(`wrangler wrote no ${MAIN_MODULE} in ${out}`)
const modules: (BundleModule & { bytes: Uint8Array })[] = [
  MAIN_MODULE,
  ...names.filter((name) => name !== MAIN_MODULE).sort(),
].map((name) => {
  const type = TYPES[name.slice(name.lastIndexOf('.'))]
  if (!type) throw new Error(`No module type for ${name}`)
  const bytes = readFileSync(join(out, name))
  return { name, type, size: bytes.length, bytes }
})
const bundle = join(root, 'generated', 'hermitbox-db.bundle')
const worker: BundleWorker = {
  compatibility_date: config.compatibility_date,
  durable_objects: config.durable_objects,
  migrations: config.migrations,
}
writeFileSync(bundle, pack(worker, modules))
console.log(`${bundle}: ${modules.length} modules`)
