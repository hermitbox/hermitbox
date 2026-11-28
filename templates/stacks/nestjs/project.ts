// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import agents from './AGENTS.md' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import smoke from './project.test.starter.mjs' with { type: 'text' }
import controller from './src/app.controller.ts.txt' with { type: 'text' }
import app from './src/app.module.ts.txt' with { type: 'text' }
import main from './src/main.ts.txt' with { type: 'text' }
import tsconfig from './tsconfig.starter.json'

export function nestjsProject(image?: string) {
  return nodeProject(
    'nestjs',
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify(lock),
      'AGENTS.md': agents,
      'project.test.mjs': smoke,
      'src/app.controller.ts': controller,
      'src/app.module.ts': app,
      'src/main.ts': main,
      'tsconfig.json': JSON.stringify(tsconfig),
    },
    'test -s dist/main.js',
    3000,
    image,
  )
}
