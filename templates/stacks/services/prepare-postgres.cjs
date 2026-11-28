// SPDX-License-Identifier: Apache-2.0
/** Install the release's digest-verified portable PostgreSQL under the sandbox data directory. */
const { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { verifiedDownload, unpack, debianPackages } = require('./package-runtime.cjs')
const pins = require('./pins.json')
const libraries = require('./libraries.json')

async function prepare() {
  const pin = process.arch === 'x64' ? pins : process.arch === 'arm64' ? pins.machines.aarch64 : undefined
  if (!pin) throw new Error('PostgreSQL requires an x86_64 or aarch64 Linux container')
  const root = __dirname
  const target = join(root, 'postgres')
  if (
    await stat(join(target, 'bin/postgres')).then(
      (s) => s.isFile(),
      () => false,
    )
  )
    return
  const staging = await mkdtemp(join(root, '.postgres-'))
  try {
    const archive = join(staging, 'postgres.tar.gz')
    await verifiedDownload(pin, archive)
    const extracted = join(staging, 'verified')
    await mkdir(extracted)
    unpack('tar', [
      '-xzf',
      archive,
      '--no-same-owner',
      '--same-permissions',
      '--strip-components=1',
      '-C',
      extracted,
    ])
    const sysroot = join(extracted, 'debian')
    await debianPackages(libraries, staging, sysroot)
    const triple = process.arch === 'x64' ? 'x86_64-linux-gnu' : 'aarch64-linux-gnu'
    const bin = join(extracted, 'bin')
    await rename(join(bin, 'psql'), join(bin, 'psql.native'))
    await writeFile(
      join(bin, 'psql'),
      [
        '#!/bin/sh',
        'set -eu',
        'bin=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
        `export LD_LIBRARY_PATH="$bin/../debian/usr/lib/${triple}:$bin/../debian/lib/${triple}"`,
        'exec "$bin/psql.native" "$@"',
        '',
      ].join('\n'),
    )
    await chmod(join(bin, 'psql'), 0o755)
    // This directory contains only verified, distributable programs. A dedicated database user runs them.
    await chmod(extracted, 0o755)
    await rename(extracted, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

prepare().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
