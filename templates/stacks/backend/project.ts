// SPDX-License-Identifier: Apache-2.0
/** Node HTTP starters differ in their routing library, source and dependency lock. */
import expressApp from '../express/app.starter.mjs' with { type: 'text' }
import expressLock from '../express/package-lock.json'
import expressManifest from '../express/package.json'
import fastifyApp from '../fastify/app.starter.mjs' with { type: 'text' }
import fastifyLock from '../fastify/package-lock.json'
import fastifyManifest from '../fastify/package.json'
import honoApp from '../hono/app.starter.mjs' with { type: 'text' }
import honoLock from '../hono/package-lock.json'
import honoManifest from '../hono/package.json'
import { nodeProject } from '../node-project.ts'
import agents from './AGENTS.md' with { type: 'text' }
import smoke from './app.test.starter.mjs' with { type: 'text' }
import dev from './dev.starter.mjs' with { type: 'text' }

const projects = new Map<string, { app: string; manifest: object; lock: object }>([
  ['express', { app: expressApp, manifest: expressManifest, lock: expressLock }],
  ['fastify', { app: fastifyApp, manifest: fastifyManifest, lock: fastifyLock }],
  ['hono', { app: honoApp, manifest: honoManifest, lock: honoLock }],
])

export function backendProject(name: string, image?: string) {
  const project = projects.get(name)
  if (!project) return
  return nodeProject(
    name,
    {
      'app.mjs': project.app,
      'app.test.mjs': smoke,
      'dev.mjs': dev,
      'AGENTS.md': agents,
      'package.json': JSON.stringify(project.manifest),
      'package-lock.json': JSON.stringify(project.lock),
    },
    `node --input-type=module -e "await import('./app.mjs')"`,
    3000,
    image,
  )
}
