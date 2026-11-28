// SPDX-License-Identifier: Apache-2.0
/** Fork-local services run unprivileged, including when a fork's UID has no /etc/passwd entry. */
const { mkdirSync, writeFileSync } = require('node:fs')
const { userInfo } = require('node:os')
const { join } = require('node:path')
const { serviceUser: projectServiceUser } = require('./base-service-user.cjs')

function serviceUser(root) {
  return projectServiceUser(root, 'nobody')
}

function postgresIdentity(root, as, library) {
  if (as.uid !== undefined) return {}
  try {
    userInfo()
    return {}
  } catch (error) {
    if (error.code !== 'ERR_SYSTEM_ERROR' || error.info?.code !== 'ENOENT' || error.info?.syscall !== 'uv_os_get_passwd') throw error
  }
  const uid = process.getuid()
  const gid = process.getgid()
  const identity = join(root, `.postgres-identity-${uid}-${gid}`)
  mkdirSync(identity, { recursive: true, mode: 0o700 })
  const passwd = join(identity, 'passwd')
  const group = join(identity, 'group')
  writeFileSync(passwd, `hermitbox:x:${uid}:${gid}:hermitbox:${root}:/bin/sh\n`, { mode: 0o600 })
  writeFileSync(group, `hermitbox:x:${gid}:\n`, { mode: 0o600 })
  const triple = process.arch === 'x64' ? 'x86_64-linux-gnu' : 'aarch64-linux-gnu'
  return {
    LD_PRELOAD: library ?? join(root, 'runtime/nss/usr/lib', triple, 'libnss_wrapper.so'),
    NSS_WRAPPER_PASSWD: passwd,
    NSS_WRAPPER_GROUP: group,
  }
}

module.exports = { serviceUser, postgresIdentity }
