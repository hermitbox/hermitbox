// SPDX-License-Identifier: Apache-2.0
import { rootCertificates } from 'node:tls'
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import archiveRetry from '../../archive_retry.py' with { type: 'text' }
import jwm from '../../desktop/jwm.xml' with { type: 'text' }
import policy from '../../desktop/policy.py' with { type: 'text' }
import web from '../../desktop/web.py' with { type: 'text' }
import webInputs from '../../process-tools/desktop-web.lock.json'
import { stackArchive } from '../archive-inputs.ts'
import images from '../native/images.json'
import agents from './AGENTS.md' with { type: 'text' }
import bootstrap from './bootstrap.sh' with { type: 'text' }
import debian from './debian.json'
import desktop from './desktop.py' with { type: 'text' }
import editor from './editor.py' with { type: 'text' }
import prepare from './prepare.py' with { type: 'text' }

export function desktopProject(image = images.desktop) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  const python = '/data/.hermitbox/desktop/python/bin/python3'
  const runtime = stackArchive('python-standalone-notices')
  return {
    name: 'desktop',
    from: image,
    isolation: 'container',
    user: '1000:1000',
    units: undefined,
    sparePorts: 3,
    workdir: '/data',
    env: {
      HERMITBOX_TOOL_TEMPLATE: 'desktop',
      PATH: '/data/.hermitbox/desktop/bin:/opt/base/bin:/usr/local/bin:/usr/bin:/bin',
      PYTHONUNBUFFERED: '1',
    },
    files: {
      'AGENTS.md': agents,
      'desktop.py': desktop,
      'editor.py': editor,
      'jwm.xml': jwm,
      'archive_retry.py': archiveRetry,
      'web.py': web,
      'policy.py': policy,
      'prepare.py': prepare,
      'bootstrap.sh': bootstrap,
      '.desktop-roots.pem': rootCertificates.join('\n') + '\n',
      '.desktop-inputs.json': JSON.stringify({ debian, web: webInputs }),
      '.desktop-python-amd64': runtime.x64.url + ' ' + runtime.x64.sha256 + '\n',
      '.desktop-python-arm64': runtime.arm64.url + ' ' + runtime.arm64.sha256 + '\n',
      'notes.txt': 'Welcome to hermitbox. Edit this note on the desktop or in the project files.\n',
    },
    run: ['sh bootstrap.sh'],
    ready: `${python} -m py_compile desktop.py editor.py && xdotool --version && scrot --version`,
    start: `exec ${python} desktop.py`,
    preview: {
      port: 8000,
      check: [
        python,
        '-c',
        [
          'import time, urllib.request',
          'client = urllib.request.build_opener(urllib.request.ProxyHandler({}))',
          'while True:',
          ' try:',
          '  with client.open("http://127.0.0.1:8000/", timeout=2): break',
          ' except OSError: time.sleep(0.25)',
        ].join('\n'),
      ],
    },
  } satisfies TemplateOptions
}
