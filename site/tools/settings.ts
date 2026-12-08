// SPDX-License-Identifier: AGPL-3.0-only
/** Version and address ownership for builds and publication; no default public hostname. */

import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { siteAddress } from '../../control/src/site-address.ts'

export type DocsChannel = 'release' | 'nightly'

const configuredChannel = process.env.HERMITBOX_DOCS_CHANNEL || 'release'
if (configuredChannel !== 'release' && configuredChannel !== 'nightly')
  throw new Error(`Invalid HERMITBOX_DOCS_CHANNEL: ${configuredChannel}`)

export const channel: DocsChannel = configuredChannel
export const version = HERMITBOX_VERSION
export const dirName = channel === 'nightly' ? 'nightly' : `v${version}`
export const versionLabel = channel === 'nightly' ? 'nightly' : `v${version}`
export const versionFooter = channel === 'nightly' ? 'nightly' : version
export const address = siteAddress(process.env.HERMITBOX_SITE_URL)
export const base = `${address.prefix}${dirName}/`
export const routePath = (id: string) =>
  `${base}${id === 'index' ? '' : `${id.replace(/\/index$/, '')}/`}`
