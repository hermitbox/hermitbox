// SPDX-License-Identifier: Apache-2.0
/** Run an independent, persistent Qdrant or Typesense server and a hot-reloading vector search. */
import { PYTHON_PROJECT_IMAGE, pythonPlan } from '../python/project.ts'
import app from './app.py' with { type: 'text' }
import download from './download.py' with { type: 'text' }
import page from './index.html.txt' with { type: 'text' }
import qdrant from './qdrant.py' with { type: 'text' }
import lock from './requirements.txt' with { type: 'text' }
import serve from './serve.py' with { type: 'text' }
import test from './test_project.py' with { type: 'text' }
import typesense from './typesense.py' with { type: 'text' }

const samples = [
  { id: 'terrace', title: 'Sun terrace', vector: [1, 0, 0] },
  { id: 'garden', title: 'Rain garden', vector: [0, 1, 0] },
  { id: 'nursery', title: 'Warm nursery', vector: [0, 0, 1] },
]
const projects = {
  qdrant: { label: 'Qdrant', source: qdrant, port: 6333 },
  typesense: { label: 'Typesense', source: typesense, port: 8108 },
}
export function vectorProject(name: keyof typeof projects, image = PYTHON_PROJECT_IMAGE) {
  const { label, source, port } = projects[name]
  return pythonPlan({
    name, image,
    files: {
      'database.py': source, 'app.py': app, 'serve.py': serve, 'test_project.py': test,
      'public/index.html': page, 'requirements.txt': lock, 'vectors.json': JSON.stringify(samples, null, 2) + '\n',
      'download.py': download,
      'AGENTS.md': [
        `# ${label} vector project`, '',
        'Search the sample growing conditions in the preview. The JSON route is `nearest?v=1,0,0`. Edit `vectors.json` to change the seeded points; add your own collections through the database client.',
        `The native ${label} database listens on loopback port ${port}. Its data lives under .hermitbox/${name}.`,
        'Start with `.venv/bin/python serve.py`. Stop the development server and run `.venv/bin/python -m unittest test_project` to exercise the real database. Build-check with `.venv/bin/python -m compileall -q app.py database.py serve.py`.',
        '',
      ].join('\n'),
    },
    run: ['.venv/bin/python download.py', '.venv/bin/python -m unittest test_project'],
    ready: '.venv/bin/python -m compileall -q app.py database.py serve.py',
    start: 'exec .venv/bin/python serve.py',
  })
}
