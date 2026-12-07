// SPDX-License-Identifier: Apache-2.0
/**
 * Makes the copy of unkernel's source that the page links (GPL-2.0 asks a
 * distributor to offer it): clones the commit `vendor.json` pins, checks the
 * clone is that commit, archives it as `unkernel-<commit>.tar.gz` and, with
 * `--upload`, puts it under `source/` in the bucket wrangler.toml binds as
 * SNAPSHOTS, where `GET /source/<file>` serves it.
 *
 *   bun examples/linux/scripts/source.ts [--upload] [directory]
 *
 * Not for the snapshots in the same bucket, which the Worker writes.
 */
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pins from '../vendor.json' with { type: 'json' }

/** The bucket the Worker serves `/source/` from: its SNAPSHOTS binding in wrangler.toml. */
const BUCKET = (() => {
  const config = Bun.TOML.parse(
    readFileSync(join(import.meta.dir, '..', 'wrangler.toml'), 'utf8'),
  ) as { r2_buckets?: { binding: string; bucket_name: string }[] }
  const bucket = config.r2_buckets?.find((b) => b.binding === 'SNAPSHOTS')
  if (!bucket)
    throw new Error('wrangler.toml has no R2 bucket bound as SNAPSHOTS')
  return bucket.bucket_name
})()
const REPOSITORY = 'https://github.com/pithings/unkernel'
const upload = process.argv.includes('--upload')
const out =
  process.argv.slice(2).find((arg) => !arg.startsWith('--')) ??
  join(import.meta.dir, '..', '.source')
const { commit, version } = pins.unkernel

function run(args: string[], cwd?: string): string {
  const result = Bun.spawnSync(args, { cwd, stderr: 'pipe' })
  if (result.exitCode !== 0) {
    throw new Error(`${args.join(' ')}: ${result.stderr.toString()}`)
  }
  return result.stdout.toString().trim()
}

const clone = join(mkdtempSync(join(tmpdir(), 'unkernel-source-')), 'unkernel')
run([
  'git',
  'clone',
  '--quiet',
  '--depth',
  '1',
  '--branch',
  `v${version}`,
  REPOSITORY,
  clone,
])
const head = run(['git', 'rev-parse', 'HEAD'], clone)
if (head !== commit) {
  throw new Error(`tag v${version} is ${head}, not the pinned ${commit}`)
}
mkdirSync(out, { recursive: true })
const file = `unkernel-${commit}.tar.gz`
const archive = join(out, file)
run(
  [
    'git',
    'archive',
    '--format=tar.gz',
    `--prefix=unkernel-${commit}/`,
    '-o',
    archive,
    commit,
  ],
  clone,
)
console.log(`archived ${archive}`)

if (upload) {
  run(
    [
      'bunx',
      'wrangler@4.169.0',
      'r2',
      'object',
      'put',
      `${BUCKET}/source/${file}`,
      '--file',
      archive,
      '--content-type',
      'application/gzip',
      '--remote',
    ],
    join(import.meta.dir, '..'),
  )
  console.log(`uploaded to ${BUCKET}/source/${file}`)
}
