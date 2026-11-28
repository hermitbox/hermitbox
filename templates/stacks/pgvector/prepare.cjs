// SPDX-License-Identifier: Apache-2.0
/** Put the verified PostgreSQL 17 extension beside the portable release's other extensions. */
const { chmod, copyFile, mkdtemp, readdir, rename, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { debianPackages } = require('./package-runtime.cjs')
const packages = require('./pgvector.json')

async function prepare() {
  const staging = await mkdtemp(join(__dirname, '.pgvector-'))
  try {
    const extracted = join(staging, 'debian')
    await debianPackages(packages, staging, extracted)
    const scripts = join(extracted, 'usr/share/postgresql/17/extension')
    const target = join(__dirname, 'postgres')
    async function publish(source, destination) {
      const temporary = join(staging, 'installing')
      await copyFile(source, temporary)
      await chmod(temporary, 0o644)
      await rename(temporary, destination)
    }
    for (const file of await readdir(scripts)) {
      if (file === 'vector.control' || /^vector--[\d.]+(?:--[\d.]+)?\.sql$/.test(file))
        await publish(join(scripts, file), join(target, 'share/extension', file))
    }
    await publish(join(extracted, 'usr/share/doc/postgresql-17-pgvector/copyright'), join(target, 'share/doc/pgvector-copyright'))
    await publish(join(extracted, 'usr/lib/postgresql/17/lib/vector.so'), join(target, 'lib/vector.so'))
  } finally {
    await rm(staging, {recursive:true, force:true})
  }
}
prepare().catch(error => {console.error(error.message);process.exitCode = 1})
