// SPDX-License-Identifier: Apache-2.0
/** Acquire Hermitbox's reviewed browser-only archive with the verified runtime libraries for this CPU. */
const { mkdtemp, rename, rm, stat, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { debianPackages, unpack, verifiedDownload } = require('./package-runtime.cjs')
const browsers = require('./browser.json')
const libraries = require('./libraries.json')

async function prepare() {
  const target = '.hermitbox-browser'
  if (
    await stat(join(target, 'executable')).then(
      (file) => file.isFile(),
      () => false,
    )
  )
    return
  const browser = browsers[process.arch]
  if (!browser) throw Error('The Chromium project requires a Linux amd64 or arm64 sandbox')
  const stage = await mkdtemp('.browser-')
  try {
    const system = join(stage, 'system')
    await debianPackages(libraries, stage, system)
    const archive = join(stage, 'headless.zip')
    await verifiedDownload(browser, archive)
    unpack(join(system, 'usr/bin/unzip'), ['-q', archive, '-d', stage])
    const cpu = process.arch === 'x64' ? 'linux64' : 'linux-arm64'
    const executable = 'chrome-headless-shell-' + cpu + '/chrome-headless-shell'
    if (!(await stat(join(stage, executable))).isFile())
      throw Error('The verified Chromium archive lacks its browser')
    await writeFile(join(stage, 'executable'), executable)
    await rm(archive)
    const { readdir } = require('node:fs/promises')
    for (const file of await readdir(stage)) if (file.endsWith('.deb')) await rm(join(stage, file))
    await rename(stage, target)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
prepare().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
