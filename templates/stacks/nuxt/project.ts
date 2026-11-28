// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import agents from './AGENTS.md' with { type: 'text' }
import page from './app/app.vue' with { type: 'text' }
import config from './nuxt.config.starter.mjs' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import smoke from './project.test.starter.mjs' with { type: 'text' }

export function nuxtProject(image?: string) {
  return nodeProject(
    'nuxt',
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify(lock),
      'AGENTS.md': agents,
      'nuxt.config.mjs': config,
      'project.test.mjs': smoke,
      'app/app.vue': page,
    },
    'test -s .output/server/index.mjs',
    3000,
    image,
    { NUXT_TELEMETRY_DISABLED: '1' },
  )
}
