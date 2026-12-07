// SPDX-License-Identifier: AGPL-3.0-only
/** Import a real Git commit through the normal CLI and reach its running app at the reported preview. */
import { expect, onTestFinished, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import images from '../../templates/coding-agents/images.json'
import viteReact from '../../templates/stacks/vite-react/package.json'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

const message = 'from the repository'
const nodeApp = {
  'message.txt': message,
  'server.cjs':
    "require('node:http').createServer((req,res)=>res.end(require('node:fs').readFileSync('message.txt'))).listen(Number(process.env.PORT), '127.0.0.1')",
}
const nodeFiles = {
  ...nodeApp,
  'package.json': JSON.stringify({
    name: 'hello-project',
    scripts: { start: 'node server.cjs' },
  }),
}
const pythonStart = 'python server.py'
/** The Vite the vite-react stack pins. */
const viteVersion = viteReact.devDependencies.vite
const examples: Record<
  string,
  {
    files: Record<string, string>
    inferred: {
      stack: string
      from?: string
      port?: number
      start?: string
      install?: string
    }
    args?: string[]
  }
> = {
  node: { files: nodeFiles, inferred: { stack: 'node' } },
  // Vite refuses a Host it doesn't know, the preview's address included.
  vite: {
    files: {
      'package.json': JSON.stringify({
        name: 'vite-project',
        private: true,
        scripts: { dev: 'vite' },
        devDependencies: { vite: viteVersion },
      }),
      'index.html': `<!doctype html><title>vite</title><p>${message}</p>`,
    },
    inferred: {
      stack: 'vite',
      port: 5173,
      start: 'npm run dev -- --host 0.0.0.0 --port 5173 --strictPort',
      install: 'npm install --no-audit --no-fund',
    },
  },
  php: {
    files: { 'public/index.php': '<?php echo "from the repository";' },
    inferred: { stack: 'php' },
  },
  devcontainer: {
    files: {
      ...nodeFiles,
      '.devcontainer/devcontainer.json': JSON.stringify({
        image: images.node,
        forwardPorts: [4321],
        postCreateCommand: 'printf "from the repository" > message.txt',
      }),
      'message.txt': 'The postCreateCommand did not run',
    },
    inferred: {
      stack: 'node',
      from: images.node,
      port: 4321,
      start: 'npm run start',
    },
  },
  dockerfile: {
    files: {
      ...nodeApp,
      Dockerfile: [
        `FROM ${images.python} AS build`,
        'EXPOSE 2222',
        `FROM ${images.node}`,
        'EXPOSE 4322',
        'CMD ["node", "server.cjs"]',
      ].join('\n'),
    },
    inferred: {
      stack: 'container',
      from: images.node,
      port: 4322,
      start: "'node' 'server.cjs'",
    },
  },
  pyproject: {
    files: {
      'pyproject.toml':
        '[project]\nname="sample"\nversion="1.0"\ndependencies=[]\n',
      'index.html': 'from the repository',
      'server.py': [
        'import os',
        'from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer',
        "ThreadingHTTPServer(('127.0.0.1', int(os.environ['PORT'])), SimpleHTTPRequestHandler).serve_forever()",
      ].join('\n'),
    },
    args: [
      '--install',
      'python -m py_compile server.py',
      '--start',
      pythonStart,
    ],
    inferred: {
      stack: 'python',
      from: images.python,
      port: 8000,
      start: pythonStart,
      install: 'python -m py_compile server.py',
    },
  },
}
for (const [name, example] of Object.entries(examples)) {
  test(
    `template from starts a committed ${name} app and reports its inference`,
    async () => {
      const path = await mkdtemp(join(tmpdir(), 'hermitbox-repo-source-'))
      onTestFinished(() => rm(path, { recursive: true, force: true }))
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          for (const [name, source] of Object.entries(example.files)) {
            const file = join(path, name)
            await mkdir(dirname(file), { recursive: true })
            await writeFile(file, source)
          }
          const git = (args: string[]) =>
            execFileSync('git', args, {
              cwd: path,
              env: {
                PATH: Bun.env.PATH,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
              },
              encoding: 'utf8',
            }).trim()
          git(['init', '-q'])
          git(['add', '.'])
          git([
            '-c',
            'user.name=Example',
            '-c',
            'user.email=example@invalid.test',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-qm',
            'Example server',
          ])
          const commit = git(['rev-parse', 'HEAD'])
          const process = Bun.spawn(
            [
              Bun.which('bun') as string,
              'cli/src/main.ts',
              'template',
              'from',
              path,
              ...(example.args ?? []),
            ],
            {
              env: {
                ...Bun.env,
                HERMITBOX_API_URL: c.d.control.apiUrl,
                HERMITBOX_API_KEY: c.d.credential.key,
              },
              stdout: 'pipe',
              stderr: 'pipe',
            },
          )
          const [output, errors, status] = await Promise.all([
            new Response(process.stdout).text(),
            new Response(process.stderr).text(),
            process.exited,
          ])
          expect(status, errors).toBe(0)
          const result = JSON.parse(output)
          expect(result.inferred).toMatchObject({ ...example.inferred, commit })
          const response = await c.app(result.previewUrl)
          expect(response.status).toBe(200)
          const body = await response.text()
          // Vite serves the page with its client script added.
          if (name === 'vite') expect(body).toContain(`<p>${message}</p>`)
          else expect(body).toBe(message)
          if (name === 'node') {
            const composed = await c.sdk.sandbox({
              template: result.template,
              services: ['redis'],
            })
            if (!composed.previewUrl)
              throw new Error('The imported service fork has no preview')
            expect(await (await c.app(composed.previewUrl)).text()).toBe(
              message,
            )
            const cache = await composed.run([
              'sh',
              '-ec',
              'test "$REDIS_URL" = redis://127.0.0.1:6379/0 && exec .hermitbox/services/redis-cli PING',
            ])
            expect(cache.code).toBe(0)
            expect(cache.stdout.trim()).toBe('PONG')
          }
        },
      )
    },
    10 * MINUTE_MS,
  )
}
