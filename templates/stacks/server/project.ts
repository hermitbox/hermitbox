// SPDX-License-Identifier: Apache-2.0
/** Bare Node and its two standalone data services share a lightweight, editable HTTP view. */
import { nodeProject } from '../node-project.ts'
import { postgresEntrypoint, withPostgres } from '../services/postgres.ts'
import { redisEntrypoint, withRedis } from '../services/redis.ts'
import app from './app.starter.mjs' with { type: 'text' }
import test from './app.test.starter.mjs' with { type: 'text' }
import dev from './dev.starter.mjs' with { type: 'text' }
import node from './node.starter.mjs' with { type: 'text' }
import pgClient from './pg-client.starter.mjs' with { type: 'text' }
import postgres from './postgres.starter.mjs' with { type: 'text' }
import redis from './redis.starter.mjs' with { type: 'text' }

const stores = {
  node: { source: node, guide: 'Edit `store.mjs` and refresh to see the new message.' },
  postgres: { source: postgres, guide: 'Use `.hermitbox/services/postgres/bin/psql "$DATABASE_URL"` to connect. Change the body for row 1 in `messages` and refresh to see it.' },
  redis: { source: redis, guide: 'Use `.hermitbox/services/redis-cli` to connect to the bundled loopback service. Set the Redis key `message` and refresh to see its value.' },
}

export function serverProject(name: string, image?: string) {
  if (name !== 'node' && name !== 'postgres' && name !== 'redis') return
  const { source, guide } = stores[name]
  const files = {
    'app.mjs': app,
    'dev.mjs': dev,
    'store.mjs': source,
    ...(name === 'postgres' ? { 'pg-client.mjs': pgClient } : {}),
    'app.test.mjs': test,
    'AGENTS.md': [
      `# ${name} project`,
      '',
      'Open the preview on port 3000 to see the current message as JSON.',
      guide,
      'Start the app with `node --watch dev.mjs` from the project directory. Source changes restart the server.',
      'Run `node --test` to test the HTTP routes and `node --check app.mjs` to check the build.',
      '',
    ].join('\n'),
  }
  const plan = {
    ...nodeProject(name, files, 'node --check app.mjs && node --check dev.mjs && node --check store.mjs', 3000, image),
    run: ['node --test'],
    start: 'exec node --watch dev.mjs',
  }
  if (name === 'postgres') return { ...withPostgres(plan), name, serviceEntrypoint: postgresEntrypoint }
  if (name === 'redis') return { ...withRedis(plan), name, serviceEntrypoint: redisEntrypoint }
  return plan
}
