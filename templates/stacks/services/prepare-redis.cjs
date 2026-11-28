// SPDX-License-Identifier: Apache-2.0
/** Install the pinned Bookworm Redis server and its client under the persistent data directory. */
const { chmod, mkdtemp, rename, rm, stat } = require('node:fs/promises')
const { join } = require('node:path')
const { debianPackages } = require('./package-runtime.cjs')
const packages = require('./redis-packages.json')

async function prepare() {
  const target = join(__dirname, 'redis')
  const installed = await stat(join(target, 'usr/bin/redis-server')).then(
    (s) => s.isFile(),
    () => false,
  )
  if (!installed) {
    const staging = await mkdtemp(join(__dirname, '.redis-'))
    try {
      const unpacked = join(staging, 'verified')
      await debianPackages(packages, staging, unpacked)
      await rename(unpacked, target)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
  await chmod(join(__dirname, 'redis-cli'), 0o755)
}
prepare().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
