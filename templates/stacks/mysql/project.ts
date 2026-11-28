// SPDX-License-Identifier: Apache-2.0
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import images from '../native/images.json'
import agents from './AGENTS.md' with { type: 'text' }
import database from './database.py' with { type: 'text' }
import query from './query.sql' with { type: 'text' }
import requirements from './requirements.txt' with { type: 'text' }
import seed from './seed.sql' with { type: 'text' }
import serve from './serve.py' with { type: 'text' }
import tests from './test_project.py' with { type: 'text' }

export function mysqlProject(image = images.mysql) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'mysql',
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: { PYTHONUNBUFFERED: '1' },
    files: {
      'AGENTS.md': agents, 'database.py': database, 'serve.py': serve, 'test_project.py': tests,
      'requirements.txt': requirements, 'query.sql': query, 'seed.sql': seed,
    },
    run: [
      '/usr/lib/mysqlsh/bin/python3.13 -m venv .venv',
      '.venv/bin/python -m pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: --require-hashes -r requirements.txt',
      '.venv/bin/python -m unittest test_project',
    ],
    ready: '.venv/bin/python -m compileall -q database.py serve.py',
    start: 'exec .venv/bin/python serve.py',
    preview: {
      port: 8000,
      check: ['sh', '-ec', "until curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:8000/; do sleep 0.25; done"],
    },
  } satisfies TemplateOptions
}
