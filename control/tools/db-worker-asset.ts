// SPDX-License-Identifier: AGPL-3.0-only
/** Builds the hermitbox-db Worker bundle (`integrations/postgres/scripts/bundle.ts`) and puts it in a
 * release's artifact directory under each machine's asset name, for `server-sign.ts` to list in
 * that machine's signed manifest. The bundle is the same bytes for every machine. */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { RELEASE_MACHINES, releaseAsset } from '../src/bundle-release.ts'
import { DB_WORKER_ASSET } from '../src/server-release.ts'

const [directory] = process.argv.slice(2)
if (!directory) throw new Error('db-worker-asset.ts <artifact-directory>')
const root = join(import.meta.dir, '../..')
const built = spawnSync(
  'bun',
  ['run', '--cwd', 'integrations/postgres', 'bundle'],
  {
    cwd: root,
    stdio: 'inherit',
  },
)
if (built.status !== 0)
  throw new Error('Building the hermitbox-db bundle failed')
const bundle = join(root, 'integrations/postgres/generated/hermitbox-db.bundle')
mkdirSync(directory, { recursive: true })
for (const arch of Object.keys(RELEASE_MACHINES)) {
  const target = join(directory, releaseAsset(DB_WORKER_ASSET, arch))
  copyFileSync(bundle, target)
  console.log(target)
}
