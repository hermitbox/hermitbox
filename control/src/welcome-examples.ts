// SPDX-License-Identifier: AGPL-3.0-only
/** Copyable callers for this install. The key is always supplied through the caller's environment. */

import { HERMITBOX_VERSION } from './generated/release.ts'
import type { Isolation } from './isolation.ts'

export const WELCOME_IMAGE = 'alpine:3.22'
export function welcomeExamples(
  origin: string,
  isolation: Isolation = 'container',
) {
  const url = new URL(origin).origin
  const image = isolation === 'container' ? WELCOME_IMAGE : ''
  const shellUrl = `'${url.replaceAll("'", "'\"'\"'")}'`
  return [
    {
      id: 'typescript',
      title: 'TypeScript',
      language: 'ts',
      setup: 'Install hermitbox. Set HERMITBOX_API_KEY in your environment.',
      code: `import { Hermitbox } from 'hermitbox'
const hermitbox = new Hermitbox({ url: ${JSON.stringify(url)}, key: process.env.HERMITBOX_API_KEY! })
const box = await hermitbox.sandbox(${image ? JSON.stringify({ image }) : '{}'})
try {
  const result = await box.run('echo hello')
  console.log(result.stdout)
  if (result.code !== 0) throw new Error('Command failed')
} finally { await box.delete() }`,
    },
    {
      id: 'python',
      title: 'Python',
      language: 'python',
      setup: 'Install hermitbox. Set HERMITBOX_API_KEY in your environment.',
      code: `import os
from hermitbox import Hermitbox
with Hermitbox(url=${JSON.stringify(url)}, key=os.environ['HERMITBOX_API_KEY']) as hermitbox:
    box = hermitbox.sandbox(${image ? `image=${JSON.stringify(image)}` : ''})
    try:
        result = box.run('echo hello')
        print(result.stdout)
        assert result.code == 0
    finally:
        box.delete()`,
    },
    {
      id: 'cli',
      title: 'CLI',
      language: 'sh',
      setup:
        'Install the hermitbox CLI. Set HERMITBOX_API_KEY in your environment.',
      code: `export HERMITBOX_API_URL=${shellUrl}\nhermitbox run${image ? ` --image ${image}` : ''} -- echo hello`,
    },
    {
      id: 'action',
      title: 'GitHub Actions',
      language: 'yaml',
      setup:
        'Add HERMITBOX_API_KEY to repository Actions secrets. Put this step in a workflow job.',
      code: `- uses: hermitbox/hermitbox/action@v${HERMITBOX_VERSION}
  with:
    url: ${JSON.stringify(url)}
    key: \${{ secrets.HERMITBOX_API_KEY }}
    image: ${JSON.stringify(image)}
    run: echo hello`,
    },
    {
      id: 'mcp',
      title: 'Agents over MCP',
      language: 'json',
      setup: `Install hermitbox. Merge this into .mcp.json; launch the agent with HERMITBOX_API_KEY set. Ask it to create a sandbox${image ? ` with image ${image}` : ''} and run echo hello.`,
      code: JSON.stringify(
        {
          mcpServers: {
            hermitbox: {
              command: 'hermitbox',
              args: ['mcp'],
              env: { HERMITBOX_API_URL: url },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'http',
      title: 'Plain HTTP',
      language: 'sh',
      setup:
        'Set HERMITBOX_API_KEY in your environment. This reads your project and its defaults.',
      code: `curl --fail --silent --show-error ${shellUrl}/v1/project \\\n  --header "Authorization: Bearer $HERMITBOX_API_KEY"`,
    },
  ]
}
