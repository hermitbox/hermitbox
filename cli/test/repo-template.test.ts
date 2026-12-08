// SPDX-License-Identifier: AGPL-3.0-only
/** The repository importer reports its pinned runtime and resolves commands without running project code locally. */
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import images from '../../templates/coding-agents/images.json'
import { finalStage } from '../src/repo-dockerfile.ts'
import {
  readRepository,
  repositoryPreviewCheck,
  repositoryStart,
  VITE_ALLOWED_HOSTS,
} from '../src/repo-template.ts'
import * as templates from '../src/template.ts'

test('infer a repository from its devcontainer, Dockerfile and package manifest', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-repo-plan-'))
  try {
    await mkdir(join(path, '.devcontainer'))
    await writeFile(
      join(path, '.devcontainer/devcontainer.json'),
      JSON.stringify({ forwardPorts: [4321] }),
    )
    await writeFile(
      join(path, 'Dockerfile'),
      'FROM node:24-bookworm-slim\nEXPOSE 3000\n',
    )
    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'docs-app',
        scripts: { dev: 'vite' },
        devDependencies: { vite: '8.3.8', vue: '3.5.46' },
      }),
    )
    await writeFile(join(path, 'package-lock.json'), '{"lockfileVersion":3}')
    const infer = Reflect.get(templates, 'inferRepository')
    expect(infer).toBeFunction()
    const result = await infer(path)
    expect(result.stack).toBe('vue')
    expect(result.from).toMatch(/@sha256:[0-9a-f]{64}$/)
    expect(result.port).toBe(4321)
    expect(result.install).toContain('npm ci')
    expect(result.start).toContain('npm run dev')
    const override = await infer(path, { port: 8080, start: 'node server.js' })
    expect(override).toMatchObject({
      port: 8080,
      start: 'node server.js',
      stack: 'vue',
    })
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('repository imports pass Vite flags only to a Vite development server', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hermitbox-repo-dev-server-'))
  try {
    const deps = { next: '16.4.6', vite: '8.3.8' }
    const viteDev = 'npm run dev -- --host 0.0.0.0 --port 5173 --strictPort'
    for (const [scripts, port, start] of [
      [{ dev: 'next dev' }, 3000, 'npm run dev'],
      [{ dev: './node_modules/.bin/vite' }, 5173, viteDev],
      [{ dev: 'npx --no-install vite' }, 5173, viteDev],
      [{ dev: 'npm exec -- vite' }, 5173, viteDev],
      [{ dev: 'NODE_ENV=development pnpm exec vite' }, 5173, viteDev],
      [{ dev: 'vite build', start: 'next start' }, 3000, 'npm run start'],
      [
        { dev: 'vite preview' },
        4173,
        'npm run dev -- --host 0.0.0.0 --port 4173 --strictPort',
      ],
      [{ dev: 'vite build && node server.js' }, 3000, 'npm run dev'],
      [{ dev: 'tsc --noEmit && vite' }, 5173, viteDev],
      [{ dev: 'node server.js "&& vite"' }, 3000, 'npm run dev'],
      [
        { start: 'vite' },
        5173,
        'npm run start -- --host 0.0.0.0 --port 5173 --strictPort',
      ],
    ] as const) {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'site', devDependencies: deps, scripts }),
      )
      expect(await templates.inferRepository(root)).toMatchObject({
        port,
        start,
      })
    }
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { dev: 'npx --no-install vite build' } }),
    )
    await expect(templates.inferRepository(root)).rejects.toThrow('Set --start')
    expect(
      await templates.inferRepository(root, { start: 'node server.js' }),
    ).toMatchObject({
      port: 3000,
      start: 'node server.js',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an imported app starts in its folder with the preview host passed to Vite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hermitbox-repo-start-'))
  try {
    const start = repositoryStart({
      workdir: root,
      start: `pwd && printenv ${VITE_ALLOWED_HOSTS}`,
    } as Parameters<typeof repositoryStart>[0])
    const host = 'sandbox-5173.preview.example.test'
    const output = execFileSync('sh', ['-c', start], {
      env: { PATH: Bun.env.PATH, HERMITBOX_PREVIEW_HOST: host },
      encoding: 'utf8',
    })
    expect(output.trim().split('\n')).toEqual([root, host])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('repository import packages one committed tree and excludes local edits', async () => {
  const source = await mkdtemp(join(tmpdir(), 'hermitbox-repo-original-'))
  const scratch = await mkdtemp(join(tmpdir(), 'hermitbox-repo-import-'))
  try {
    const git = (args: string[]) =>
      execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim()
    git(['init', '-q'])
    await writeFile(join(source, 'package.json'), '{"name":"committed"}')
    git(['add', 'package.json'])
    git([
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@invalid.test',
      'commit',
      '-qm',
      'Initial app',
    ])
    const commit = git(['rev-parse', 'HEAD'])
    await writeFile(join(source, 'package.json'), '{"name":"uncommitted"}')
    await writeFile(join(source, 'local-settings'), 'local')
    const result = await readRepository(source, scratch)
    expect(result.commit).toBe(commit)
    expect(await Bun.file(join(result.tree, 'package.json')).json()).toEqual({
      name: 'committed',
    })
    expect(await readdir(result.tree)).toEqual(['package.json'])
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(scratch, { recursive: true, force: true })
  }
})

test('pyproject inference locates FastAPI and supports an independent install override', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-repo-python-'))
  try {
    await writeFile(
      join(path, 'pyproject.toml'),
      '[project]\nname="demo"\nversion="1"\ndependencies=["fastapi[standard]>=0.121"]\n',
    )
    await mkdir(join(path, 'app'))
    await writeFile(
      join(path, 'app', 'main.py'),
      'from fastapi import FastAPI\napp = FastAPI()',
    )
    const plan = await templates.inferRepository(path)
    expect(plan.from).toContain('python:3.12.')
    expect(plan.install).toContain('pip install .')
    expect(plan.start).toContain('uvicorn app.main:app')
    expect(
      (await templates.inferRepository(path, { install: 'uv sync' })).install,
    ).toBe('uv sync')
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('Dockerfile inference takes the final stage and its last command', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-repo-stages-'))
  try {
    await writeFile(
      join(path, 'Dockerfile'),
      [
        'FROM node:24 AS builder',
        'EXPOSE 2222',
        'RUN npm run build',
        'CMD ["node","build.js"]',
        'FROM node:24-bookworm-slim AS runtime',
        'EXPOSE 4321/tcp',
        'COPY --from=builder /app /app',
        'CMD ["node","old.js"]',
        'CMD ["node","server.js"]',
      ].join('\n'),
    )
    const image = `example.invalid/project@sha256:${'1'.repeat(64)}`
    const plan = await templates.inferRepository(path, { image })
    expect(plan).toMatchObject({
      from: image,
      port: 4321,
      start: "'node' 'server.js'",
    })
    expect(
      (
        await templates.inferRepository(path, {
          image,
          port: 8001,
          start: 'override',
        })
      ).start,
    ).toBe('override')
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('Dockerfile distinguishes a staged CMD from an inherited command and shell entrypoints', () => {
  const base = 'FROM node:24\nCMD ["server.js"]\n'
  expect(finalStage(`${base}ENTRYPOINT ["node"]`)?.start).toBe(
    "'node' 'server.js'",
  )
  expect(
    finalStage(
      'FROM node:24 AS proto\nCMD ["old.js"]\nFROM proto\nENTRYPOINT ["node"]',
    )?.start,
  ).toBe("'node'")
  expect(finalStage(`${base}ENTRYPOINT node standalone.js`)?.start).toBe(
    'node standalone.js',
  )
  expect(
    finalStage('FROM node:24\nENTRYPOINT node standalone.js\nCMD ["ignored"]')
      ?.start,
  ).toBe('node standalone.js')
})

test('manifest-free Docker projects use the HTTP client present in known runtime images', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-runtime-probe-'))
  try {
    const unknown = `example.invalid/custom@sha256:${'1'.repeat(64)}`
    for (const [image, client] of [
      [images.node, 'node'],
      [images.python, 'python'],
      [unknown, 'sh'],
    ] as const) {
      await writeFile(
        join(path, 'Dockerfile'),
        `FROM ${image}\nEXPOSE 4322\nCMD ["./serve"]\n`,
      )
      const plan = await templates.inferRepository(path)
      expect(plan.stack).toBe('container')
      expect(plan.from).toBe(image)
      expect(repositoryPreviewCheck(plan)[0]).toBe(client)
      expect(repositoryPreviewCheck(plan).join(' ')).toContain(
        'http://127.0.0.1:4322/',
      )
      expect(repositoryPreviewCheck(plan, 'project-check')).toEqual([
        'sh',
        '-c',
        'project-check',
      ])
      expect(plan.shellProbe).toBe(image === unknown)
      expect(plan.python).toBe(false)
    }
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('Python repository readiness reaches the local application with a proxy configured', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-python-probe-'))
  let appHits = 0
  const app = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      appHits++
      return new Response('ready')
    },
  })
  try {
    await writeFile(
      join(path, 'pyproject.toml'),
      '[project]\nname="fixture"\nversion="1"\n',
    )
    const plan = await templates.inferRepository(path, {
      start: 'python app.py',
      port: app.port,
    })
    const proxy = 'http://127.0.0.1:0/'
    const child = Bun.spawn(repositoryPreviewCheck(plan), {
      env: {
        ...Bun.env,
        HTTP_PROXY: proxy,
        http_proxy: proxy,
        NO_PROXY: '',
        no_proxy: '',
      },
    })
    const stop = setTimeout(() => child.kill(), 4000)
    try {
      expect(await child.exited).toBe(0)
      expect(appHits).toBe(1)
    } finally {
      clearTimeout(stop)
    }
  } finally {
    app.stop(true)
    await rm(path, { recursive: true, force: true })
  }
}, 10000)

test('Wrangler inference supports toml, json, jsonc, bare repos, Vite precedence and flag overrides', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-wrangler-plan-'))
  try {
    await writeFile(
      join(path, 'wrangler.toml'),
      'name = "counter"\nmain = "src/index.ts"\ncompatibility_date = "2026-11-01"\n',
    )
    const bare = await templates.inferRepository(path)
    expect(bare).toMatchObject({
      stack: 'wrangler',
      port: 8787,
      start:
        '/data/.hermitbox/wrangler/node_modules/.bin/wrangler dev --ip 0.0.0.0 --port 8787',
      environment: {
        WRANGLER_SEND_METRICS: 'false',
        XDG_CONFIG_HOME: '/data/.hermitbox/config',
        SSL_CERT_FILE: '/data/.hermitbox/ssl/cert.pem',
      },
    })
    expect(bare.install).toContain('/data/.hermitbox/ssl/cert.pem')
    expect(bare.install).toContain('--prefix /data/.hermitbox/wrangler')

    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'counter',
        scripts: { dev: 'wrangler dev' },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    const pkgPlan = await templates.inferRepository(path)
    expect(pkgPlan).toMatchObject({
      stack: 'wrangler',
      port: 8787,
      start: 'npm run dev -- --ip 0.0.0.0 --port 8787',
    })
    expect(pkgPlan.install).toContain('npm install --no-audit --no-fund')
    expect(pkgPlan.install).toContain('/data/.hermitbox/ssl/cert.pem')
    expect(await templates.inferRepository(path, { port: 9900 })).toMatchObject(
      {
        port: 9900,
        start: 'npm run dev -- --ip 0.0.0.0 --port 9900',
      },
    )

    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'counter',
        scripts: { dev: 'wrangler dev --port 9000' },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    expect(await templates.inferRepository(path)).toMatchObject({
      port: 9000,
      start: 'npm run dev -- --ip 0.0.0.0',
    })

    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'counter',
        scripts: { dev: 'wrangler dev --ip 127.0.0.1' },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    expect(await templates.inferRepository(path)).toMatchObject({
      port: 8787,
      start: './node_modules/.bin/wrangler dev --ip 0.0.0.0 --port 8787',
    })

    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'counter',
        scripts: {
          dev: 'node generate.js && FOO=bar npx wrangler dev --remote --ip 127.0.0.1 --port 8799',
        },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    expect(await templates.inferRepository(path)).toMatchObject({
      port: 8799,
      start:
        'sh -c \'export PATH="$PWD/node_modules/.bin:$PATH" && node generate.js && exec env FOO=bar wrangler dev --remote --ip 0.0.0.0 --port 8799\'',
    })

    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'counter',
        scripts: { dev: 'wrangler dev --var "A:b" --ip 127.0.0.1' },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    await expect(templates.inferRepository(path)).rejects.toThrow(
      'Set --start to the repository command that serves its preview',
    )

    await rm(join(path, 'wrangler.toml'))
    await writeFile(
      join(path, 'wrangler.jsonc'),
      '{\n  // Custom local dev port\n  "name": "worker",\n  "dev": { "port": 9123 },\n}\n',
    )
    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'worker',
        scripts: { start: 'npx wrangler dev' },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    expect(await templates.inferRepository(path)).toMatchObject({
      stack: 'wrangler',
      port: 9123,
      start: 'npm run start -- --ip 0.0.0.0 --port 9123',
    })

    await rm(join(path, 'wrangler.jsonc'))
    await writeFile(join(path, 'wrangler.json'), '{"name":"json-worker"}')
    expect(await templates.inferRepository(path)).toMatchObject({
      stack: 'wrangler',
      port: 8787,
      start: 'npm run start -- --ip 0.0.0.0 --port 8787',
    })

    await writeFile(
      join(path, 'wrangler.jsonc'),
      '{"name":"vite-worker","dev":{"port":9123}}',
    )
    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'vite-worker',
        scripts: { dev: 'vite' },
        devDependencies: { vite: '8.3.8', wrangler: '4.169.0' },
      }),
    )
    expect(await templates.inferRepository(path)).toMatchObject({
      stack: 'vite',
      port: 5173,
      start: 'npm run dev -- --host 0.0.0.0 --port 5173 --strictPort',
    })
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('a wrangler script that changes directory still finds the package binary', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hermitbox-repo-cd-'))
  try {
    await mkdir(join(path, 'worker'))
    await mkdir(join(path, 'node_modules/.bin'), { recursive: true })
    await writeFile(
      join(path, 'node_modules/.bin/wrangler'),
      '#!/bin/sh\necho "$PWD $*"\n',
      { mode: 0o755 },
    )
    await writeFile(join(path, 'worker/wrangler.toml'), 'name = "worker"\n')
    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({
        name: 'counter',
        scripts: { dev: 'cd worker && wrangler dev --ip 127.0.0.1' },
        devDependencies: { wrangler: '4.169.0' },
      }),
    )
    const { start } = await templates.inferRepository(path)
    expect(start).toBe(
      'sh -c \'export PATH="$PWD/node_modules/.bin:$PATH" && cd worker && exec wrangler dev --ip 0.0.0.0 --port 8787\'',
    )
    const ran = execFileSync('sh', ['-c', start ?? ''], {
      cwd: path,
      encoding: 'utf8',
    })
    expect(ran.trim()).toBe(
      `${join(path, 'worker')} dev --ip 0.0.0.0 --port 8787`,
    )
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})
