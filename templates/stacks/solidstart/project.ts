// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import smoke from '../nuxt/project.test.starter.mjs' with { type: 'text' }
import dev from '../react-router/dev.starter.mjs' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import app from './src/app.jsx' with { type: 'text' }
import client from './src/entry-client.jsx' with { type: 'text' }
import server from './src/entry-server.jsx' with { type: 'text' }
import vite from './vite.config.mjs' with { type: 'text' }

export function solidStartProject(image?: string) {
  return nodeProject(
    'solidstart',
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify(lock),
      'AGENTS.md': agents,
      'dev.mjs': dev,
      'project.test.mjs': smoke,
      'vite.config.mjs': vite,
      'src/app.jsx': app,
      'src/entry-client.jsx': client,
      'src/entry-server.jsx': server,
    },
    'test -s .output/server/index.mjs',
    5173,
    image,
  )
}
