// SPDX-License-Identifier: AGPL-3.0-only
/** One-command site setup/check. Dependencies stay in this checkout; lifecycle scripts stay off.
 * The site is built twice: under its published, versioned base as docs.hermitbox.dev serves it,
 * where a link that escapes the base fails, and at the root for the browser check. */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = dirname(fileURLToPath(import.meta.url))
const published = { HERMITBOX_SITE_URL: 'https://docs.hermitbox.dev/' }
for (const [command, env] of [
  [
    [
      'bun',
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--cache-dir',
      'node_modules/.cache/bun',
    ],
    {},
  ],
  [['bun', 'tools/build.ts'], published],
  [['bun', 'tools/build.ts'], {}],
  [
    [
      'bun',
      join(cwd, '../node_modules/typescript/bin/tsc'),
      '--noEmit',
      '-p',
      'tsconfig.json',
    ],
    {},
  ],
  [['bun', 'tools/browser.ts'], {}],
] as const) {
  const child = Bun.spawn([...command], {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (await child.exited) throw new Error('Site check failed')
}
