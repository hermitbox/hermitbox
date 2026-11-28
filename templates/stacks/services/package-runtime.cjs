// SPDX-License-Identifier: Apache-2.0
/** Verify distribution bytes before extracting a private service runtime. */
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { createReadStream, createWriteStream } = require('node:fs')
const { mkdir, chmod } = require('node:fs/promises')
const { join } = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')

async function verifiedDownload(pin, file) {
  const response = await fetch(pin.url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body) throw new Error(`Service download failed with HTTP ${response.status}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: 'wx', mode: 0o600 }))
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  if (digest.digest('hex') !== pin.sha256) throw new Error('Service download digest mismatch')
}

function unpack(command, args) {
  if (spawnSync(command, args, { stdio: 'inherit' }).status !== 0)
    throw new Error('Could not unpack the service runtime')
}

async function debianPackages(packages, staging, target) {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : undefined
  if (!arch) throw new Error('Service packages require an amd64 or arm64 Linux container')
  await mkdir(target)
  for (const pkg of packages[arch]) {
    const file = join(staging, `${pkg.name}.deb`)
    await verifiedDownload(pkg, file)
    unpack('dpkg-deb', ['--extract', file, target])
  }
  await chmod(target, 0o755)
}
module.exports = { verifiedDownload, unpack, debianPackages }
