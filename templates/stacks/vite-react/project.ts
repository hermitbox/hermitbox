// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import dev from '../vite/dev.mjs' with { type: 'text' }
import html from '../vite/index.html.txt' with { type: 'text' }
import test from '../vite/project.test.mjs' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import view from './src/App.jsx' with { type: 'text' }
import main from './src/main.js' with { type: 'text' }
import config from './vite.config.mjs' with { type: 'text' }

export function reactProject(image?: string) {
  return nodeProject('vite-react', {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
    'AGENTS.md': agents,
    'index.html': html,
    'dev.mjs': dev,
    'vite.config.mjs': config,
    'src/main.js': main,
    'src/App.jsx': view,
    'project.test.mjs': test,
  }, 'test -x node_modules/.bin/vite', 5173, image)
}
