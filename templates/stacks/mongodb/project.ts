// SPDX-License-Identifier: Apache-2.0
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import images from '../native/images.json'
import serviceUser from '../services/service-user.cjs' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import query from './query.json'
import server from './server.cjs' with { type: 'text' }
import start from './start.cjs' with { type: 'text' }
import test from './test.cjs' with { type: 'text' }
import testScript from './test.sh' with { type: 'text' }

export function mongodbProject(image = images.mongodb) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'mongodb',
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: { HOME: '/data' },
    files: {
      '.mongodb/mongosh/config': JSON.stringify({ enableTelemetry: false }) + '\n',
      'AGENTS.md': agents, 'service-user.cjs': serviceUser, 'server.cjs': server, 'start.js': start,
      'query.json': JSON.stringify(query, null, 2) + '\n', 'test.js': test, 'test.sh': testScript,
    },
    run: ['sh test.sh'],
    ready: `mongosh --nodb --norc --quiet --eval "require('./server.cjs'); print('MongoDB project loaded')"`,
    start: 'exec mongosh --nodb --norc --quiet --file start.js',
    preview: {
      port: 8000,
      check: ['bash', '-ec', [
        'until (exec 3<>/dev/tcp/127.0.0.1/8000 &&',
        "  printf 'GET / HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3 &&",
        '  read -r protocol status rest <&3 && test "$status" = 200); do sleep 0.25; done',
      ].join('\n')],
    },
  } satisfies TemplateOptions
}
