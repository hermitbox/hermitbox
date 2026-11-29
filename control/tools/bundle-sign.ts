// SPDX-License-Identifier: AGPL-3.0-only
/** Sign an already built host archive with the release statement's distinct domain. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashFile } from '../../cli/src/bundle-download.ts'
import { bundleStatement, HOST_BUNDLE } from '../src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../src/generated/release.ts'
import { releasePrivateKey, signRelease } from '../src/release-signature.ts'

const [directory, privateKey] = process.argv.slice(2)
if (!directory || !privateKey)
  throw new Error('bundle-sign.ts <artifact-directory> <private-key-file>')
const digest = await hashFile(join(directory, HOST_BUNDLE))
writeFileSync(
  join(directory, `${HOST_BUNDLE}.sig`),
  signRelease(
    releasePrivateKey(readFileSync(privateKey)),
    Buffer.from(bundleStatement(HERMITBOX_VERSION, digest)),
  ),
)
