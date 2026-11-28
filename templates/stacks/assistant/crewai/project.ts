// SPDX-License-Identifier: Apache-2.0
/** The Python CrewAI flow uses the same local CPU model and SDK application as the Node starters. */
import { stackArchive } from '../../archive-inputs.ts'
import packageRuntime from '../../services/package-runtime.cjs' with { type: 'text' }
import { assistantProject } from '../project.ts'
import handler from './respond.starter.mjs' with { type: 'text' }
import flow from './flow.py' with { type: 'text' }
import installPython from './install-python.starter.mjs' with { type: 'text' }
import requirements from './requirements.txt' with { type: 'text' }

export function crewProject(image?: string) {
  const base = assistantProject('ai-sdk-chat', image)
  const node = '/data/.hermitbox/node/bin/node'
  const { 'package-lock.json': _lock, 'package.json': _manifest, ...files } = base.files
  return {
    ...base, name: 'crewai',
    env: {...base.env, HOME:'/data', OTEL_SDK_DISABLED:'true', CREWAI_DISABLE_TELEMETRY:'true', CREWAI_TRACING_ENABLED:'false'},
    files: {
      ...files, 'public/index.html': files['public/index.html'].replaceAll('Vercel AI SDK chat','CrewAI chat'),
      'respond.mjs':handler, 'flow.py':flow, 'install-python.mjs':installPython, 'requirements.txt':requirements,
      'python-runtime.json':JSON.stringify(stackArchive('python-standalone-notices')), 'package-runtime.cjs':packageRuntime,
      'AGENTS.md': [
        '# CrewAI chat', '', 'The CrewAI Flow in flow.py prepares the message and runs it against the fork-local CPU model. Edit instructions.txt to guide the next answer, or edit the flow itself. Refresh the preview after editing public/index.html.',
        'Start the application with LD_LIBRARY_PATH=/app .hermitbox/node/bin/node --watch serve.mjs. Test the chat application with .hermitbox/node/bin/node --test. Build-check the flow with .venv/bin/python -m py_compile flow.py.', '',
      ].join('\n'),
    },
    run: [
      'sh download.sh', 'sh install-node.sh', node + ' --use-env-proxy --use-system-ca install-python.mjs',
      '.hermitbox/python/install/bin/python3 -m venv .venv',
      // pip downloads every wheel into TMPDIR before installing; the memory-backed /tmp can't hold CrewAI's.
      'tmp=$(mktemp -d /data/.pip-build-XXXXXX) && trap \'rm -rf "$tmp"\' EXIT && TMPDIR="$tmp" .venv/bin/python -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: --require-hashes -r requirements.txt',
      '.venv/bin/python -c "from flow import ChatFlow"', node + ' --test',
    ],
    ready: base.ready + ' && .venv/bin/python -m py_compile flow.py',
  }
}
