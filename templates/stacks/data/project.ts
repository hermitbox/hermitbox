// SPDX-License-Identifier: Apache-2.0
/** The two embedded database projects store their database and editable query in the sandbox. */
import { PYTHON_PROJECT_IMAGE, pythonPlan } from '../python/project.ts'
import app from './app.py' with { type: 'text' }
import duckdbLock from './duckdb-requirements.txt' with { type: 'text' }
import duckdb from './duckdb.py' with { type: 'text' }
import sqlite from './sqlite.py' with { type: 'text' }
import test from './test_app.py' with { type: 'text' }

export function dataProject(name: string, image = PYTHON_PROJECT_IMAGE) {
  if (name !== 'sqlite' && name !== 'duckdb') return
  const python = name === 'duckdb' ? '.venv/bin/python' : 'python'
  const database = `project.${name}`
  const files: Record<string, string> = {
    'app.py': app,
    'database.py': name === 'duckdb' ? duckdb : sqlite,
    'test_app.py': test,
    'query.sql': 'SELECT item, quantity FROM inventory ORDER BY item;\n',
    'AGENTS.md': [
      `# ${name === 'duckdb' ? 'DuckDB' : 'SQLite'} project`,
      '',
      `The warm project includes a seeded \`${database}\`. Each sandbox owns its copy.`,
      'Edit `query.sql` and refresh the preview to see up to 100 result rows.',
      `Use \`${python} app.py query\` to run the same query from the project directory.`,
      `Start the preview with \`${python} app.py serve\`. It serves JSON on port 8000.`,
      `In Python scripts, call \`database.connect(database.DATABASE, readonly=False)\` to edit data and commit changes.`,
      `Run \`${python} -m unittest\` to test and \`${python} -m compileall -q app.py database.py\` to check the build.`,
      '',
    ].join('\n'),
  }
  if (name === 'duckdb') files['requirements.txt'] = duckdbLock
  return pythonPlan({
    name,
    image,
    files,
    run: [`${python} -m unittest`, `${python} app.py init`],
    ready: `${python} -m compileall -q app.py database.py && ${python} app.py query`,
    start: `exec ${python} app.py serve`,
  })
}
