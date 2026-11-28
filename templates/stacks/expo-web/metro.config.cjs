// SPDX-License-Identifier: Apache-2.0
const { getDefaultConfig } = require('expo/metro-config')
const config = getDefaultConfig(__dirname)
const mount = process.env.HERMITBOX_PREVIEW_PATH

if (mount) {
  // Metro registers each HMR graph by its bundle URL. The edge strips the mount
  // from HTTP requests, while the browser registers the externally visible URL.
  const rewrite = config.server.rewriteRequestUrl || ((value) => value)
  config.server.rewriteRequestUrl = (value) => {
    const absolute = /^[a-z]+:\/\//i.test(value)
    const url = new URL(value, 'http://localhost')
    if (url.pathname.startsWith(mount + '/')) {
      url.pathname = url.pathname.slice(mount.length)
      value = absolute ? url.href : url.pathname + url.search
    }
    return rewrite(value)
  }
}
module.exports = config
