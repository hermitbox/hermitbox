// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import dev from '../vite/dev.mjs' with { type: 'text' }
import smoke from '../vite/project.test.mjs' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import index from './index.html.txt' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import page from './src/app.html.txt' with { type: 'text' }
import component from './src/app.ts.txt' with { type: 'text' }
import main from './src/main.ts.txt' with { type: 'text' }
import tsconfig from './tsconfig.app.json'
import vite from './vite.config.mjs' with { type: 'text' }

export function angularProject(image?: string) {
  return nodeProject(
    'angular',
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify(lock),
      'AGENTS.md': agents,
      'dev.mjs': dev,
      'index.html': index,
      'project.test.mjs': smoke,
      'tsconfig.app.json': JSON.stringify(tsconfig),
      'vite.config.mjs': vite,
      'src/main.ts': main,
      'src/app.ts': component,
      'src/app.html': page,
    },
    'test -s dist/index.html',
    5173,
    image,
  )
}
