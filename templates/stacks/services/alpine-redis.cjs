// SPDX-License-Identifier: Apache-2.0
/** Install the two verified Redis image layers needed by an Alpine guest. */
const { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { unpack, verifiedDownload } = require('./package-runtime.cjs')
const pins = require('./alpine-redis.json')

async function downloadLayer(digest, archive) {
  const url = 'https://mirror.gcr.io/v2/library/redis/blobs/' + digest
  await verifiedDownload({ url, sha256: digest.slice('sha256:'.length) }, archive)
}

async function installed(target, manifest) {
  try {
    return (await readFile(join(target, 'manifest'), 'utf8')).trim() === manifest
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function prepare() {
  const platform = pins.platforms[process.arch]
  if (process.platform !== 'linux' || !platform) throw Error('The Alpine Redis service requires Linux amd64 or arm64')
  const target = join(__dirname, 'redis')
  if (await installed(target, platform.manifest)) return
  const work = await mkdtemp(join(__dirname, '.redis-'))
  try {
    // The private staging directory encloses public distribution files used by the separate service uid.
    process.umask(0o022)
    const root = join(work, 'runtime')
    const licenses = join(root, 'usr/share/licenses')
    await mkdir(licenses, { recursive: true })
    const binaries = join(work, 'binaries.tgz')
    await downloadLayer(platform.binaries, binaries)
    unpack('tar', ['-xzf', binaries, '-C', root, 'usr/local/bin/redis-cli', 'usr/local/bin/redis-server'])
    await rename(join(root, 'usr/local/bin'), join(root, 'usr/bin'))
    const libraries = join(work, 'libraries.tgz')
    await downloadLayer(platform.libraries, libraries)
    unpack('tar', ['-xzf', libraries, '-C', root, 'usr/lib/libcrypto.so.3', 'usr/lib/libssl.so.3'])

    // Keep the exact source archive used by the image, including all bundled license notices.
    const archive = join(licenses, 'redis-' + pins.version + '.tar.gz')
    await verifiedDownload(pins.source, archive)
    await chmod(archive, 0o644)
    unpack('tar', ['-xzf', archive, '-C', licenses, 'redis-' + pins.version + '/COPYING'])
    const openssl = join(licenses, 'openssl')
    await mkdir(openssl)
    for (const [name, pin] of Object.entries(pins.openssl)) {
      const notice = join(openssl, name)
      await verifiedDownload(pin, notice)
      await chmod(notice, 0o644)
    }

    await writeFile(join(root, 'manifest'), platform.manifest + '\n')
    try {
      await rename(root, target)
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !(await installed(target, platform.manifest))) throw error
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

prepare().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
