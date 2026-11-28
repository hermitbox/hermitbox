// SPDX-License-Identifier: Apache-2.0
module.exports = {
  basePath: process.env.HERMITBOX_PREVIEW_PATH || '',
  allowedDevOrigins: process.env.HERMITBOX_PREVIEW_HOST ? [process.env.HERMITBOX_PREVIEW_HOST] : [],
}
