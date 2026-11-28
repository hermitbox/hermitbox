// SPDX-License-Identifier: Apache-2.0
/** Warm an editable local retrieval app with LangGraph or LlamaIndex and a hash-locked Python environment. */
import { PYTHON_PROJECT_IMAGE, pythonPlan } from '../python/project.ts'
import app from './app.py' with { type: 'text' }
import graphLock from './langgraph-requirements.txt' with { type: 'text' }
import graph from './langgraph.py' with { type: 'text' }
import indexLock from './llamaindex-requirements.txt' with { type: 'text' }
import index from './llamaindex.py' with { type: 'text' }
import test from './test_project.py' with { type: 'text' }

const projects = {
  langgraph: { label: 'LangGraph', lock: graphLock, pipeline: graph, description: 'A state graph normalizes the request, then routes searches to SQLite FTS5.' },
  llamaindex: { label: 'LlamaIndex', lock: indexLock, pipeline: index, description: 'A vector index ranks documents using local TF–IDF embeddings.' },
}
const documents = [
  { title: 'Bicycle maintenance', text: 'Check tire pressure before riding your bicycle.' },
  { title: 'Herb garden', text: 'Give basil a sunny spot and water the garden regularly.' },
  { title: 'Astronomy notes', text: 'Dark skies help observers see a meteor shower.' },
]

export function knowledgeProject(name: keyof typeof projects, image = PYTHON_PROJECT_IMAGE) {
  const { label, lock, pipeline, description } = projects[name]
  return pythonPlan({
    name, image,
    files: {
      'requirements.txt': lock, 'pipeline.py': pipeline, 'app.py': app, 'test_project.py': test,
      'documents.json': JSON.stringify(documents, null, 2) + '\n',
      'AGENTS.md': [
        `# ${label} document search`, '', description,
        'Search from the preview, or open `search?q=bicycle` for JSON. Edit `documents.json` to update the corpus immediately, or edit `pipeline.py` to change retrieval. Queries and documents stay local.',
        'Start with `.venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8000 --reload`.',
        'Test with `.venv/bin/python -m unittest test_project`. Build-check with `.venv/bin/python -m compileall -q app.py pipeline.py`.', '',
      ].join('\n'),
    },
    run: ['.venv/bin/python -m unittest test_project'],
    ready: '.venv/bin/python -m compileall -q app.py pipeline.py',
    start: 'exec .venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8000 --reload',
  })
}
