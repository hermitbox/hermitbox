// SPDX-License-Identifier: Apache-2.0
/** A genuine vector SQL extension in the existing fork-local PostgreSQL project. */
import { serverProject } from '../server/project.ts'
import pins from './packages.json'
import prepare from './prepare.cjs' with { type: 'text' }
import store from './store.starter.mjs' with { type: 'text' }

export function pgvectorProject(image?: string) {
  const base = serverProject('postgres', image)
  if (!base) throw new Error('PostgreSQL project unavailable')
  return {
    ...base, name: 'pgvector',
    files: {
      ...base.files, 'store.mjs': store,
      '.hermitbox/services/pgvector.json': JSON.stringify(pins),
      '.hermitbox/services/prepare-pgvector.cjs': prepare,
      'query.sql': "SELECT name FROM hermitbox_vector_samples ORDER BY location <-> '[1,0,0]'::vector LIMIT 1;\n",
      'AGENTS.md': [
        '# PostgreSQL vector search', '',
        'This fork runs PostgreSQL with the pgvector extension. Its port-3000 preview shows the nearest point to the coordinates in `query.sql`. Edit the query and refresh, or use `.hermitbox/services/postgres/bin/psql "$DATABASE_URL"` to work with the local database.',
        'Start the database and app with `node .hermitbox/services/start.cjs sh .hermitbox/services/app.sh`. Run `node --test` for HTTP tests and `node --check store.mjs` to check the store module.',
        '',
      ].join('\n'),
    },
    run: [...base.run, 'node --use-env-proxy --use-system-ca .hermitbox/services/prepare-pgvector.cjs'],
  }
}
