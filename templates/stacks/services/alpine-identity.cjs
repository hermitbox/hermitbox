// SPDX-License-Identifier: Apache-2.0
/** Use the image's ordinary user, or supply musl PostgreSQL with the fork's numeric identity. */
const { join } = require('node:path')
const { serviceUser, postgresIdentity } = require('./common-service-user.cjs')

exports.serviceUser = serviceUser
exports.postgresIdentity = (root, as) =>
  postgresIdentity(root, as, join(root, 'postgres/nss/usr/lib/libnss_wrapper.so'))
