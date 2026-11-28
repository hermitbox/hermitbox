// SPDX-License-Identifier: Apache-2.0
/** Node projects install integrity-locked dependencies and check a real HTTP preview before returning. */
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import type { TemplateOptions } from '../../sdk/typescript/src/index.ts'
import images from '../coding-agents/images.json'

export const NODE_PROJECT_IMAGE = images.node

export function nodeProject(name: string, files: Record<string, string>, ready: string, port: number, image = NODE_PROJECT_IMAGE, env: Record<string, string> = {}) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name,
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: { NPM_CONFIG_CACHE: '/tmp/npm', ...env },
    files,
    run: [
      `cache=$(mktemp -d /data/.npm-build-XXXXXX) && trap 'rm -rf "$cache"' EXIT && npm ci --no-audit --no-fund --cache "$cache"`,
      'npm test',
    ],
    ready,
    start: 'exec npm run dev',
    preview: {
      port,
      check: [
        'node',
        '--input-type=module',
        '-e',
        [
          "import { setTimeout } from 'node:timers/promises';",
          'for (;;) {',
          `const response = await fetch("http://127.0.0.1:${port}/", { redirect: "manual" }).catch(() => null);`,
          'await response?.body?.cancel();',
          `if (response?.status === ${StatusCodes.OK}) break;`,
          `await setTimeout(${SECOND_MS / 4});`,
          '}',
        ].join('\n'),
      ],
    },
  } satisfies TemplateOptions
}
