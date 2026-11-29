// SPDX-License-Identifier: AGPL-3.0-only
/** Maintainer opt-in command. No destination is contacted or written while the switch is off. */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HERMITBOX_VERSION } from '../control/src/generated/release.ts'
import { files, sourceGit } from './tools/artifact.ts'
import {
  assertRelease,
  publishSite,
  type SiteManifest,
} from './tools/publish.ts'

if (process.env.HERMITBOX_SITE_PUBLISH !== '1') {
  console.log(
    'Site publication is off. A maintainer may enable HERMITBOX_SITE_PUBLISH=1.',
  )
  process.exit(0)
}
const site = dirname(fileURLToPath(import.meta.url))
const root = dirname(site)
const url = process.env.HERMITBOX_SITE_URL
const webroot = process.env.HERMITBOX_SITE_PUBLISH_DIR
if (!url || !webroot)
  throw new Error(
    'Set HERMITBOX_SITE_URL and HERMITBOX_SITE_PUBLISH_DIR for the existing static host',
  )
const commit = sourceGit(root, 'rev-parse', 'HEAD')
assertRelease(root, HERMITBOX_VERSION, commit)
const tracked = new Set(sourceGit(root, 'ls-files', '-z').split('\0'))
if (
  files(join(site, 'public')).some(
    (file) => !tracked.has(`site/public/${file}`),
  )
)
  throw new Error('Publish only tracked public assets')
const build = Bun.spawn([process.execPath, 'site/check.ts'], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
})
if (await build.exited)
  throw new Error('Site checks failed; publication refused')
const { sourceFiles } = await import('./tools/sources.ts')
if (sourceFiles().some((file) => !tracked.has(file)))
  throw new Error('Publish only tracked canonical sources')
const manifest: SiteManifest = JSON.parse(
  readFileSync(join(site, '.build/build.json'), 'utf8'),
)
console.log(
  publishSite({
    repository: root,
    artifact: join(site, 'dist', `v${HERMITBOX_VERSION}`),
    webroot,
    url,
    manifest,
  }),
)
