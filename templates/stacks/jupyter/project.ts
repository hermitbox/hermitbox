// SPDX-License-Identifier: Apache-2.0
/** Warm a data-science notebook and run an authenticated JupyterLab for each fork. */
import { PYTHON_PROJECT_IMAGE, pythonPlan } from '../python/project.ts'
import notebook from './analysis.ipynb' with { type: 'text' }
import requirements from './jupyter-requirements.txt' with { type: 'text' }
import ready from './ready.py' with { type: 'text' }
import server from './server.py' with { type: 'text' }
import test from './test_project.py' with { type: 'text' }

export function jupyterProject(image = PYTHON_PROJECT_IMAGE) {
  const plan = pythonPlan({
    name: 'jupyter',
    image,
    files: {
      'requirements.txt': requirements,
      'project/analysis.ipynb': notebook,
      'project/sales.csv': 'day,units\nMonday,8\nTuesday,12\n',
      'server.py': server,
      'ready.py': ready,
      'test_project.py': test,
      'AGENTS.md': [
        '# Jupyter data project',
        '',
        'Open the preview, then sign in with the token in `.hermitbox/jupyter/access-token`. Every server start generates a fresh token. The file is outside the notebook browser.',
        'Edit `project/analysis.ipynb` or `project/sales.csv`, then run the cells to update the summary and chart.',
        'Run `.venv/bin/python -m unittest test_project` to execute the sample in its kernel, or `.venv/bin/python -m compileall -q server.py ready.py` to check the server.',
        'Start JupyterLab with `.venv/bin/python server.py`. Its loopback listener uses port 8000.',
        '',
      ].join('\n'),
    },
    run: ['mkdir -p .hermitbox/ipython .hermitbox/matplotlib && .venv/bin/python -m unittest test_project'],
    ready: '.venv/bin/python -m compileall -q server.py ready.py test_project.py',
    start: 'exec .venv/bin/python server.py',
  })
  return {
    ...plan,
    env: {
      ...plan.env,
      HOME: '/data',
      JUPYTER_RUNTIME_DIR: '/data/.hermitbox/jupyter/runtime',
      JUPYTER_CONFIG_DIR: '/data/.hermitbox/jupyter/config',
      IPYTHONDIR: '/data/.hermitbox/ipython',
      MPLCONFIGDIR: '/data/.hermitbox/matplotlib',
      OPENBLAS_NUM_THREADS: '1',
    },
    preview: { ...plan.preview, check: ['.venv/bin/python', 'ready.py'] },
  }
}
