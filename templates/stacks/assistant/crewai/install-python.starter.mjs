// SPDX-License-Identifier: Apache-2.0
/** Install the official relocatable Python build with its complete notices and build manifest. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'
import runtime from './package-runtime.cjs'

const target = '.hermitbox/python'
if (!await access(join(target, 'install/bin/python3')).then(() => true, () => false)) {
  const inputs = JSON.parse(await readFile('python-runtime.json','utf8'))
  const pin = inputs[process.arch]
  if (!pin) throw Error('The Python assistant requires a Linux amd64 or arm64 runtime')
  const stage = await mkdtemp('.hermitbox/install-python-')
  try {
    const archive = join(stage, 'python.tar.zst')
    await runtime.verifiedDownload(pin, archive)
    const output = join(stage, 'runtime')
    await mkdir(output)
    const tar = spawn('tar', ['--extract','--file=-','--no-same-owner','--strip-components=1','-C',output,'--','python/install','python/licenses','python/PYTHON.json'], {stdio:['pipe','ignore','inherit']})
    const [[status]] = await Promise.all([once(tar, 'exit'),pipeline(createReadStream(archive),createZstdDecompress(),tar.stdin)])
    if (status !== 0) throw Error('The verified Python distribution could not be installed')
    await rename(output, target)
  } finally { await rm(stage,{recursive:true,force:true}) }
}
