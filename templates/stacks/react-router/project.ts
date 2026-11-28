// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import dev from './dev.starter.mjs' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import client from './app/entry.client.jsx' with { type: 'text' }
import root from './app/root.jsx' with { type: 'text' }
import routes from './app/routes.starter.mjs' with { type: 'text' }
import page from './app/routes/home.jsx' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import smoke from './project.test.starter.mjs' with { type: 'text' }
import config from './react-router.config.starter.mjs' with { type: 'text' }
import vite from './vite.config.mjs' with { type: 'text' }

export function reactRouterProject(image?: string) {
  return nodeProject(
    'react-router',
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify(lock),
      'AGENTS.md': agents,
      'dev.mjs': dev,
      'project.test.mjs': smoke,
      'react-router.config.ts': config,
      'vite.config.mjs': vite,
      'app/entry.client.jsx': client,
      'app/root.jsx': root,
      'app/routes.ts': routes,
      'app/routes/home.jsx': page,
    },
    'test -s build/server/index.js',
    5173,
    image,
  )
}
