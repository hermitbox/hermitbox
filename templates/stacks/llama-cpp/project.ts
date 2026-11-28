// SPDX-License-Identifier: Apache-2.0
/** Fork a CPU llama.cpp server with a local model and editable static chat page. */
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import images from '../native/images.json'
import download from './download.sh' with { type: 'text' }
import page from './index.html.txt' with { type: 'text' }

const modelFile = 'SmolLM2-135M-Instruct-Q4_K_M.gguf'
const modelRevision = '09816acd5d99df7be770d85ea30822623dab342c'
const digest = '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d'
const port = 8080
export function llamaProject(image = images.llama) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'llama-cpp', from: image, isolation: 'container', units: undefined, workdir: '/data', env: { LD_LIBRARY_PATH: '/app' },
    files: {
      'public/index.html': page,
      'download.sh': download,
      'model.url': `https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/${modelRevision}/${modelFile}\n`,
      'model.sha256': `${digest}  model.gguf\n`,
      'AGENTS.md': [
        '# Local CPU model', '',
        'Open the preview and enter a short question. The server also accepts OpenAI-style requests to `v1/chat/completions` with model name `smollm2`.',
        'Edit `public/index.html` and reload the preview to change the chat page. The warmed snapshot includes the digest-verified GGUF, so each fork can start offline.',
        'Run `sh download.sh` to fetch the pinned model, and `sha256sum -c model.sha256` to verify it.',
        'Start with `/app/llama-server -m model.gguf --alias smollm2 --ctx-size 1024 --parallel 1 --threads 2 --gpu-layers 0 --host 127.0.0.1 --port 8080 --path public`. Check `/health` once the model loads.',
        'Runtime: llama.cpp (MIT). Model: Hugging Face SmolLM2-135M-Instruct (Apache-2.0), quantized to Q4_K_M by Bartowski. The pinned artifact is recorded in `model.url`.','',
      ].join('\n'),
    },
    run: ['sh download.sh'],
    ready: 'sha256sum -c model.sha256 && /app/llama-server --version',
    start: `exec /app/llama-server -m model.gguf --alias smollm2 --ctx-size 1024 --parallel 1 --threads 2 --gpu-layers 0 --host 127.0.0.1 --port ${port} --path public`,
    preview: { port, check: ['sh','-ec',`until curl --noproxy '*' --fail --silent http://127.0.0.1:${port}/health >/dev/null; do sleep 0.25; done`] },
  } satisfies TemplateOptions
}
