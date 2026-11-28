// SPDX-License-Identifier: Apache-2.0
/** Start a local service as the image's ordinary user and traverse its private data directory. */
const { execFileSync } = require('node:child_process')
const { chmodSync, chownSync, lstatSync } = require('node:fs')
const { dirname } = require('node:path')

function serviceUser(root, account = 'node') {
  const as = {}
  if (process.getuid() === 0) {
    as.uid = Number(execFileSync('id', ['-u', account], { encoding: 'utf8' }).trim())
    as.gid = Number(execFileSync('id', ['-g', account], { encoding: 'utf8' }).trim())
    // Some engines create /data with a private umask. Allow only the service group
    // to traverse the three enclosing directories while keeping their contents private.
    for (const path of [dirname(dirname(root)), dirname(root), root]) {
      const dir = lstatSync(path)
      if (!dir.isDirectory()) throw new Error('A service requires a real stack data directory')
      if (dir.mode & 0o001 || dir.uid === as.uid || (dir.gid === as.gid && dir.mode & 0o010)) continue
      if (dir.gid !== as.gid && dir.mode & 0o070)
        throw new Error('The service group cannot traverse the stack data directory')
      if (dir.gid !== as.gid) chownSync(path, dir.uid, as.gid)
      chmodSync(path, (dir.mode & 0o7777) | 0o010)
    }
  }
  return as
}
module.exports = { serviceUser }
