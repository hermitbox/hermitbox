// SPDX-License-Identifier: Apache-2.0
/** The starter is embedded in the released CLI and control so both prepare the same source. */
import { nodeProject } from '../node-project.ts'
import agents from './AGENTS.md' with { type: 'text' }
import layout from './app/layout.jsx' with { type: 'text' }
import page from './app/page.jsx' with { type: 'text' }
import dev from './dev.cjs' with { type: 'text' }
import configuration from './next.config.js' with { type: 'text' }
import manifest from './package.json'
import lockfile from './package-lock.json'
import projectTest from './page.test.cjs' with { type: 'text' }


export function nextProject(image?: string) {
  return nodeProject('nextjs', {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify(lockfile),
      'app/layout.jsx': layout,
      'app/page.jsx': page,
      'page.test.cjs': projectTest,
      'dev.cjs': dev,
      'next.config.js': configuration,
      'AGENTS.md': agents,
    }, 'test -x node_modules/.bin/next', 3000, image, { NEXT_TELEMETRY_DISABLED: '1' })
}
