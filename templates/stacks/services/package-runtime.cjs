// SPDX-License-Identifier: Apache-2.0
/** Verify distribution bytes before extracting a private service runtime. */
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { createReadStream, createWriteStream } = require('node:fs')
const { mkdir, chmod, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')

// Pinned bytes are read first from Hermitbox's content-addressed input mirror
// (infra/cache/, the address templates/archive_retry.py's INPUT_MIRROR names), so
// a stack never waits on, or loads, an upstream archive. One try there; anything
// but the pinned bytes moves on to the pinned address. HERMITBOX_INPUT_MIRROR set
// empty turns the mirror off.
const inputMirror = (process.env.HERMITBOX_INPUT_MIRROR ?? 'https://cache.hbx.sh').replace(/\/+$/, '')
// The mirror's Browser Integrity Check refuses a bare runtime User-Agent
// (archive_retry.USER_AGENT is the same).
const userAgent = 'hermitbox (+https://github.com/hermitbox/hermitbox)'
// A dropped connection or a bare 5xx from upstream is worth another try; a digest
// that differs on a whole download is not, so only fetch and transfer errors retry.
const downloadAttempts = 3

async function downloadOnce(url, file) {
  const response = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body) throw new Error(`Service download failed with HTTP ${response.status}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: 'wx', mode: 0o600 }))
}

async function sha256(file) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

async function fromMirror(pin, file) {
  if (!inputMirror || !/^[0-9a-f]{64}$/.test(pin.sha256)) return false
  try {
    await downloadOnce(`${inputMirror}/sha256/${pin.sha256}`, file)
    if ((await sha256(file)) === pin.sha256) return true
  } catch {}
  await rm(file, { force: true })
  return false
}

async function verifiedDownload(pin, file) {
  if (await fromMirror(pin, file)) return
  for (let attempt = 1; ; attempt++) {
    try {
      await downloadOnce(pin.url, file)
      break
    } catch (error) {
      await rm(file, { force: true })
      if (attempt >= downloadAttempts) throw error
      console.error(`${error.message}; retrying (${attempt + 1} of ${downloadAttempts})`)
      await new Promise(resolve => setTimeout(resolve, attempt * 2_000))
    }
  }
  if ((await sha256(file)) !== pin.sha256) throw new Error('Service download digest mismatch')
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
