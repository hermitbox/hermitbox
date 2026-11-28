// SPDX-License-Identifier: Apache-2.0
const { verifiedDownload } = require('./package-runtime.cjs')
const [url, sha256, file] = process.argv.slice(2)
verifiedDownload({ url, sha256 }, file).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
