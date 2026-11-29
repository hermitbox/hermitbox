// SPDX-License-Identifier: AGPL-3.0-only
/** Version and address ownership for builds and publication; no default public hostname. */

import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { siteAddress } from '../../control/src/site-address.ts'

export const version = HERMITBOX_VERSION
export const address = siteAddress(process.env.HERMITBOX_SITE_URL)
export const base = `${address.prefix}v${version}/`
export const routePath = (id: string) =>
  `${base}${id === 'index' ? '' : `${id.replace(/\/index$/, '')}/`}`
