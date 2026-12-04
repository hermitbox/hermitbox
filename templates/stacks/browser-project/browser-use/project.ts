// SPDX-License-Identifier: Apache-2.0
/** The local browser-use SDK controls the same confined Chromium as the JS browser projects. */
import { stackArchive } from '../../archive-inputs.ts'
import installPython from '../../assistant/crewai/install-python.starter.mjs' with { type: 'text' }
import { browserProject } from '../project.ts'
import requirements from './requirements.txt' with { type: 'text' }
import scenario from './scenario.py' with { type: 'text' }
import supervisor from './scenario.starter.mjs' with { type: 'text' }

export function browserUseProject(image?: string) {
  const base = browserProject('puppeteer', image)
  return {
    ...base,
    name: 'browser-use',
    files: {
      ...base.files,
      'scenario.py': scenario,
      'scenario.mjs': supervisor,
      'install-python.mjs': installPython,
      'requirements.txt': requirements,
      'python-runtime.json': JSON.stringify(stackArchive('python-standalone-notices')),
      'index.html': base.files['index.html'].replaceAll('Puppeteer browser project', 'browser-use project'),
      'AGENTS.md': [
        '# browser-use project',
        '',
        'Edit page.html to change the local sample. The Run button drives its browser-use scenario, clicks the counter and returns a screenshot. Change scenario.py to adjust those checks.',
        'The Python SDK attaches to a confined Chromium process in this fork. Its debugging socket is available only on loopback. The project requires a node with Chromium sandbox support.',
        'Start the preview with node --watch dev.mjs. Test with the Run button or POST /run. Build-check with .venv/bin/python -m py_compile scenario.py and node --check scenario.mjs.',
        '',
      ].join('\n'),
    },
    run: [
      ...base.run,
      'mkdir -p .hermitbox && node --use-env-proxy --use-system-ca install-python.mjs',
      '.hermitbox/python/install/bin/python3 -m venv .venv',
      '.venv/bin/python -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: --no-deps --require-hashes -r requirements.txt',
      '.venv/bin/python -m py_compile scenario.py',
    ],
    ready: base.ready + ' && .venv/bin/python -c "from browser_use import Browser"',
  }
}
