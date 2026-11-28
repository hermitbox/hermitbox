// SPDX-License-Identifier: Apache-2.0
/** A fork-local CPU model is available to each project through its own chat SDK. */
import { llamaProject } from '../llama-cpp/project.ts'
import aiLock from './ai-sdk-chat/package-lock.json'
import aiManifest from './ai-sdk-chat/package.json'
import aiResponse from './ai-sdk-chat/respond.starter.mjs' with { type: 'text' }
import page from './chat-page.html.txt' with { type: 'text' }
import http from './http.starter.mjs' with { type: 'text' }
import install from './install-node.sh' with { type: 'text' }
import mastraLock from './mastra/package-lock.json'
import mastraManifest from './mastra/package.json'
import mastraResponse from './mastra/respond.starter.mjs' with { type: 'text' }
import agentsLock from './openai-agents/package-lock.json'
import agentsManifest from './openai-agents/package.json'
import agentsResponse from './openai-agents/respond.starter.mjs' with { type: 'text' }
import server from './serve.starter.mjs' with { type: 'text' }
import test from './test.starter.mjs' with { type: 'text' }

const projects = {
  'ai-sdk-chat': { label: 'Vercel AI SDK', manifest: aiManifest, lock: aiLock, handler: aiResponse },
  mastra: { label: 'Mastra', manifest: mastraManifest, lock: mastraLock, handler: mastraResponse },
  'openai-agents': { label: 'OpenAI Agents SDK', manifest: agentsManifest, lock: agentsLock, handler: agentsResponse },
}

export function assistantProject(name: keyof typeof projects, image?: string) {
  const project = projects[name]
  const base = llamaProject(image)
  const node = '/data/.hermitbox/node/bin/node'
  return {
    ...base, name,
    files: {
      ...base.files,
      'package.json': JSON.stringify(project.manifest),
      'package-lock.json': JSON.stringify(project.lock),
      'instructions.txt': 'You are a friendly assistant. Answer in one short sentence.\n',
      'public/index.html': page.replaceAll('Local assistant', project.label + ' chat'),
      'install-node.sh': install, 'http.mjs': http, 'respond.mjs': project.handler, 'serve.mjs': server, 'app.test.mjs': test,
      'AGENTS.md': [
        '# ' + project.label + ' chat', '',
        'The preview sends your message to this SDK and the local SmolLM2 CPU model. Change instructions.txt to guide the next response, or edit public/index.html and refresh to change the interface.',
        'Start the model and SDK application with LD_LIBRARY_PATH=/app .hermitbox/node/bin/node --watch serve.mjs. The chat interface is on port 8000. The local model uses an ephemeral loopback port.',
        'Run .hermitbox/node/bin/node --test to test the SDK application. Check its build with .hermitbox/node/bin/node --check serve.mjs and .hermitbox/node/bin/node --check respond.mjs.',
        'The snapshot holds the verified model, Node runtime and locked SDK packages. Each fork runs locally without provider credentials.', '',
      ].join('\n'),
    },
    run: [
      ...base.run,
      'sh install-node.sh',
      'cache=$(mktemp -d /data/.npm-build-XXXXXX) && trap \'rm -rf "$cache"\' EXIT && PATH="/data/.hermitbox/node/bin:$PATH" npm ci --ignore-scripts --no-audit --no-fund --cache "$cache"',
      node + ' --test',
    ],
    ready: base.ready + ' && ' + node + ' --check serve.mjs && ' + node + ' --check respond.mjs',
    start: 'exec ' + node + ' --watch serve.mjs',
    preview: {port:8000, check:['sh','-ec',"until curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:8000/; do sleep 0.25; done"]},
  }
}
