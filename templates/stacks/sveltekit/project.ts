// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import dev from '../vite/dev.mjs' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import smoke from './project.test.starter.mjs' with { type: 'text' }
import html from './src/app.html.txt' with { type: 'text' }
import page from './src/routes/+page.svelte' with { type: 'text' }
import vite from './vite.config.mjs' with { type: 'text' }

export function sveltekitProject(image?: string) {
  return nodeProject('sveltekit', {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
    'AGENTS.md': agents,
    'dev.mjs': dev,
    'project.test.mjs': smoke,
    'vite.config.mjs': vite,
    'src/app.html': html,
    'src/routes/+page.svelte': page,
  }, 'test -f build/handler.js', 5173, image)
}
