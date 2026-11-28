// SPDX-License-Identifier: Apache-2.0
/** Python runtime and web projects share a pinned interpreter and keep their dependencies in the fork. */
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import images from '../../coding-agents/images.json'
import djangoLock from './django-requirements.txt' with { type: 'text' }
import djangoApp from './django.py' with { type: 'text' }
import fastapiLock from './fastapi-requirements.txt' with { type: 'text' }
import fastapiApp from './fastapi.py' with { type: 'text' }
import flaskLock from './flask-requirements.txt' with { type: 'text' }
import flaskApp from './flask.py' with { type: 'text' }
import page from './index.html.txt' with { type: 'text' }
import djangoTest from './test_django.py' with { type: 'text' }
import fastapiTest from './test_fastapi.py' with { type: 'text' }
import flaskTest from './test_flask.py' with { type: 'text' }
import runtimeTest from './test_runtime.py' with { type: 'text' }

export const PYTHON_PROJECT_IMAGE = images.python
const port = 8000
const frameworks = {
  flask: {
    label: 'Flask',
    source: flaskApp,
    test: flaskTest,
    lock: flaskLock,
    command: `-m flask --app app run --reload --no-debugger --host 0.0.0.0 --port ${port}`,
  },
  fastapi: {
    label: 'FastAPI',
    source: fastapiApp,
    test: fastapiTest,
    lock: fastapiLock,
    command: `-m uvicorn app:app --host 0.0.0.0 --port ${port} --reload --reload-dir .`,
  },
  django: {
    label: 'Django',
    source: djangoApp,
    test: djangoTest,
    lock: djangoLock,
    // Django's own reloader records its first file times only once its server answers, so an edit
    // made just after the preview opens is never seen. watchfiles watches before Django starts.
    command: `-m watchfiles --filter python '.venv/bin/python app.py runserver --noreload 0.0.0.0:${port}' .`,
  },
}
export function pythonProject(name: string, image = PYTHON_PROJECT_IMAGE) {
  const web = name === 'flask' || name === 'fastapi' || name === 'django' ? frameworks[name] : undefined
  if (!web && name !== 'python') return
  const python = web ? '.venv/bin/python' : 'python'
  const command = `${python} ${web?.command ?? `-m http.server --directory public --bind 0.0.0.0 ${port}`}`
  const files: Record<string, string> = web
    ? { 'requirements.txt': web.lock, 'app.py': web.source, 'test_app.py': web.test }
    : { 'public/index.html': page, 'test_app.py': runtimeTest }
  const source = web ? 'app.py' : 'public/index.html'
  files['AGENTS.md'] = [
    `# ${web?.label ?? 'Python'} project`,
    '',
    `The project serves HTTP on port ${port}. Edit \`${source}\` and refresh the preview.`,
    `Start it from the project directory with \`${command}\`.`,
    '',
    `Test with \`${python} -m unittest\`. Check the Python build with \`${python} -m compileall -q ${web ? 'app.py ' : ''}test_app.py\`.`,
    ...(web ? ['The warm snapshot includes the hash-locked dependencies in `.venv`.'] : []),
    '',
  ].join('\n')
  return pythonPlan({
    name,
    image,
    files,
    run: [`${python} -m unittest`],
    ready: `${python} -m compileall -q ${web ? 'app.py ' : ''}test_app.py`,
    start: `exec ${command}`,
  })
}

interface PythonPlan {
  name: string
  image: string
  files: Record<string, string>
  run: string[]
  ready: string
  start: string
}

export function pythonPlan({ name, image, files, run, ready, start }: PythonPlan) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  const install = files['requirements.txt']
    ? ['python -m venv --copies .venv && .venv/bin/python -m pip install --no-cache-dir --require-hashes -r requirements.txt']
    : []
  return {
    name,
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: { PYTHONUNBUFFERED: '1' },
    files,
    run: [...install, ...run],
    ready,
    start,
    preview: {
      port,
      check: [
        'python',
        '-c',
        [
          'import time, urllib.request',
          'client = urllib.request.build_opener(urllib.request.ProxyHandler({}))',
          'while True:',
          ' try:',
          `  with client.open("http://127.0.0.1:${port}/", timeout=2) as response: break`,
          ' except OSError: time.sleep(0.25)',
        ].join('\n'),
      ],
    },
  } satisfies TemplateOptions
}
