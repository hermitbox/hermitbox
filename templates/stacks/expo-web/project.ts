// SPDX-License-Identifier: Apache-2.0
import { nodeProject } from '../node-project.ts'
import agents from './AGENTS.md' with { type: 'text' }
import app from './App.jsx' with { type: 'text' }
import config from './app.starter.mjs' with { type: 'text' }
import dev from './dev.starter.mjs' with { type: 'text' }
import entry from './index.starter.mjs' with { type: 'text' }
import lock from './package-lock.json'
import manifest from './package.json'
import metro from './metro.config.cjs' with { type: 'text' }
import babel from './babel.config.cjs' with { type: 'text' }
import smoke from './project.test.starter.mjs' with { type: 'text' }

export function expoWebProject(image?: string) {
  return nodeProject('expo-web', {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
    'AGENTS.md': agents,
    'App.jsx': app,
    'app.config.js': config,
    'dev.mjs': dev,
    'index.js': entry,
    'metro.config.cjs': metro,
    'babel.config.cjs': babel,
    'project.test.mjs': smoke,
  }, 'test -s dist/index.html', 8081, image, { EXPO_NO_TELEMETRY: '1' })
}
