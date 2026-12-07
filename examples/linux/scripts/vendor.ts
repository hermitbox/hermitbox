// SPDX-License-Identifier: Apache-2.0
/**
 * Fetches what the page runs, at the versions `vendor.json` pins, into
 * `public/vendor/` (ignored by git): unkernel's browser build and kernel,
 * its Alpine image, xterm.js, and the design system's tokens and fonts from
 * `site/public/design-system/`. Every download is checked against its pinned
 * digest before anything is written, and nothing in a package is changed.
 *
 * Not for deploying: `wrangler deploy` uploads `public/` as it is after this.
 */
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pins from '../vendor.json' with { type: 'json' }

const root = join(import.meta.dir, '..')
const out = join(root, 'public', 'vendor')
// The site's design system: its tokens and fonts, their licence and the icon.
const designSystem = new URL(
  '../../../site/public/design-system/',
  import.meta.url,
).pathname
const licence = new URL('../../../site/public/OFL-1.1.txt', import.meta.url)
  .pathname
const icon = new URL('../../../site/public/favicon.svg', import.meta.url)
  .pathname

/** Downloads `url` and refuses it unless its digest is `expected`. */
async function fetchChecked(
  url: string,
  algorithm: 'sha256' | 'sha512',
  expected: string,
  encoding: 'hex' | 'base64',
): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`GET ${url}: ${response.status} ${response.statusText}`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actual = createHash(algorithm).update(bytes).digest(encoding)
  if (actual !== expected) {
    throw new Error(`${url}: ${algorithm} ${actual}, expected ${expected}`)
  }
  return bytes
}

/** Downloads an npm tarball, checks its integrity and unpacks it. */
async function unpackNpm(tarball: string, integrity: string): Promise<string> {
  const [algorithm, digest] = integrity.split('-', 2)
  if (algorithm !== 'sha512' || !digest) {
    throw new Error(`${tarball}: unsupported integrity ${integrity}`)
  }
  const bytes = await fetchChecked(tarball, 'sha512', digest, 'base64')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-linux-'))
  const file = join(dir, 'package.tgz')
  writeFileSync(file, bytes)
  const tar = Bun.spawnSync(['tar', '-xzf', file, '-C', dir])
  if (tar.exitCode !== 0) {
    throw new Error(`tar ${tarball}: ${tar.stderr.toString()}`)
  }
  return join(dir, 'package')
}

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

const unkernel = await unpackNpm(pins.unkernel.tarball, pins.unkernel.integrity)
mkdirSync(join(out, 'unkernel'))
for (const file of ['web.mjs', 'unkernel.wasm', '_chunks']) {
  cpSync(join(unkernel, 'dist', file), join(out, 'unkernel', file), {
    recursive: true,
  })
}
for (const file of ['LICENSE', 'LICENSE-MIT', 'THIRD-PARTY.md', 'README.md']) {
  cpSync(join(unkernel, file), join(out, 'unkernel', file))
}

const alpine = await fetchChecked(
  pins.alpine.url,
  'sha256',
  pins.alpine.sha256,
  'hex',
)
writeFileSync(join(out, 'alpine.erofs'), alpine)

const xterm = await unpackNpm(pins.xterm.tarball, pins.xterm.integrity)
const fit = await unpackNpm(pins.xtermFit.tarball, pins.xtermFit.integrity)
mkdirSync(join(out, 'xterm'))
cpSync(join(xterm, 'lib', 'xterm.mjs'), join(out, 'xterm', 'xterm.mjs'))
cpSync(join(xterm, 'css', 'xterm.css'), join(out, 'xterm', 'xterm.css'))
cpSync(join(xterm, 'LICENSE'), join(out, 'xterm', 'LICENSE'))
cpSync(join(fit, 'lib', 'addon-fit.mjs'), join(out, 'xterm', 'addon-fit.mjs'))

mkdirSync(join(out, 'ds'))
cpSync(join(designSystem, 'tokens.css'), join(out, 'ds', 'tokens.css'))
cpSync(licence, join(out, 'ds', 'OFL-1.1.txt'))
cpSync(icon, join(out, 'ds', 'favicon.svg'))
cpSync(join(designSystem, 'fonts'), join(out, 'ds', 'fonts'), {
  recursive: true,
})

writeFileSync(
  join(out, 'pins.json'),
  `${JSON.stringify({ unkernel: pins.unkernel, alpine: pins.alpine }, null, 2)}\n`,
)
console.log(`vendored into ${out}`)
