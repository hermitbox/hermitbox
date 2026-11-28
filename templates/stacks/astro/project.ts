// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import agents from './AGENTS.md' with { type: 'text' }
import config from './astro.config.starter.mjs' with { type: 'text' }
import dev from './dev.starter.mjs' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import smoke from './project.test.starter.mjs' with { type: 'text' }
import page from './src/pages/index.astro' with { type: 'text' }

export function astroProject(image?: string) {
  return nodeProject('astro', {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
    'AGENTS.md': agents,
    'astro.config.mjs': config,
    'dev.mjs': dev,
    'project.test.mjs': smoke,
    'src/pages/index.astro': page,
  }, 'test -s dist/index.html', 4321, image, { ASTRO_TELEMETRY_DISABLED: '1' })
}
