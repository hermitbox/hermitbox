// SPDX-License-Identifier: AGPL-3.0-only
/** Inspect a committed project's declarative files. Installation and start commands run in its sandbox. */
import { join } from 'node:path'
import { NODE_PROJECT_IMAGE } from '../../templates/stacks/node-project.ts'
import { PYTHON_PROJECT_IMAGE } from '../../templates/stacks/python/project.ts'
import { finalStage } from './repo-dockerfile.ts'
import { nativeRepository } from './repo-native.ts'

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024
const WEB_PORT = 3000
const VITE_PORT = 5173
const PYTHON_PORT = 8000

type Overrides = {
  image?: string
  port?: number
  install?: string
  start?: string
}
type Package = {
  name?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function packageStart(scripts: Package['scripts']) {
  for (const name of ['dev', 'start']) {
    const command = scripts?.[name]?.trim()
    if (!command) continue
    // npm passes appended arguments to the final command in a simple && chain.
    const chain = command.split('&&')
    if (
      chain.some((part) => /[;&|<>\n]/.test(part)) ||
      (chain.length > 1 && /['"\\`$()#]/.test(command))
    )
      return { name }
    const invocation = chain[chain.length - 1]
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '')
      .replace(
        /^(?:npx(?:\s+--no-install)?|npm\s+exec\s+--|(?:pnpm|yarn)\s+exec|bunx)\s+/,
        '',
      )
    const [program, ...args] = invocation.split(/\s+/)
    if (!/^(?:(?:\.\/)?node_modules\/\.bin\/)?vite$/.test(program))
      return { name }
    if (
      args[0] === 'build' ||
      args[0] === 'optimize' ||
      args.some((arg) => ['--help', '-h', '--version', '-v'].includes(arg))
    )
      continue
    return { name, vitePort: args[0] === 'preview' ? 4173 : VITE_PORT }
  }
}

async function manifest(root: string, name: string) {
  const file = Bun.file(join(root, name))
  if (!(await file.exists())) return
  if (file.size > MAX_MANIFEST_BYTES)
    throw new Error(`${name} exceeds the manifest size limit`)
  return file.text()
}

function pinnedImage(image: string | undefined, fallback: string) {
  if (!image) return fallback
  if (/@sha256:[a-f0-9]{64}$/.test(image)) return image
  if (
    /^(?:docker\.io\/(?:library\/)?)?node:24(?:\.22(?:\.1)?)?(?:-bookworm(?:-slim)?)?$/.test(
      image,
    )
  )
    return NODE_PROJECT_IMAGE
  if (
    /^(?:docker\.io\/(?:library\/)?)?python:3\.12(?:\.14)?(?:-slim(?:-bookworm)?)?$/.test(
      image,
    )
  )
    return PYTHON_PROJECT_IMAGE
  throw new Error(
    'Select a digest-pinned runtime with --image for this repository',
  )
}

export async function inferRepository(root: string, overrides: Overrides = {}) {
  const [pkgText, pyText, requirements, devText, rootDev, docker] =
    await Promise.all(
      [
        'package.json',
        'pyproject.toml',
        'requirements.txt',
        '.devcontainer/devcontainer.json',
        '.devcontainer.json',
        'Dockerfile',
      ].map((name) => manifest(root, name)),
    )
  type DevContainer = {
    image?: string
    forwardPorts?: (number | string)[]
    build?: unknown
    dockerFile?: string
    postCreateCommand?: unknown
  }
  const dev = Bun.JSONC.parse(devText ?? rootDev ?? '{}') as DevContainer
  if (!overrides.image && (dev.build || dev.dockerFile))
    throw new Error(
      'Supply a digest-pinned --image for a custom development container build',
    )
  const stage = finalStage(docker)
  if (stage?.custom && !overrides.image)
    throw new Error(
      'Build this custom Dockerfile and provide its digest with --image',
    )
  const lock = await Bun.file(join(root, 'package-lock.json')).exists()
  const pkg: Package | undefined = pkgText ? JSON.parse(pkgText) : undefined
  const python = !pkg && (pyText !== undefined || requirements !== undefined)
  const native =
    pkg || python
      ? undefined
      : await nativeRepository(root, (name) => manifest(root, name))
  if (!pkg && !python && !native && !docker && !dev.image && !overrides.image)
    throw new Error(
      'Could not infer a runtime. Provide --image, --port and --start',
    )
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
  const pythonDeps = pyText
    ? (Bun.TOML.parse(pyText) as { project?: { dependencies?: string[] } })
    : {}
  const depText = [
    ...(pythonDeps.project?.dependencies ?? []),
    requirements ?? '',
  ]
    .join('\n')
    .toLowerCase()
  const stack = pkg
    ? (['next', 'vue', 'react', 'fastify', 'express', 'hono', 'vite'].find(
        (name) => name in deps,
      ) ?? 'node')
    : python
      ? (['fastapi', 'django', 'flask'].find((name) =>
          new RegExp(`(?:^|\\n)${name}\\b`).test(depText),
        ) ?? 'python')
      : (native?.stack ?? 'container')
  const script = packageStart(pkg?.scripts)
  const port =
    overrides.port ??
    Number(
      dev.forwardPorts?.find((value) => typeof value === 'number') ??
        stage?.port ??
        script?.vitePort ??
        (python ? PYTHON_PORT : WEB_PORT),
    )
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('The preview port must be within 1–65535')
  const from = pinnedImage(
    overrides.image ?? dev.image ?? stage?.from,
    python ? PYTHON_PROJECT_IMAGE : (native?.from ?? NODE_PROJECT_IMAGE),
  )
  if (
    native?.requiresInstall &&
    overrides.install === undefined &&
    !overrides.image &&
    !dev.image &&
    !stage?.custom &&
    !dev.postCreateCommand
  )
    throw new Error(
      'Set --install for this Composer project or provide its built image',
    )
  let install = overrides.install ?? native?.install
  if (install === undefined && pkg) {
    const alt = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
    if (
      !lock &&
      (
        await Promise.all(
          alt.map((name) => Bun.file(join(root, name)).exists()),
        )
      ).some(Boolean)
    )
      throw new Error(
        'Set --install to the command for the repository package manager',
      )
    install = lock
      ? 'npm ci --no-audit --no-fund'
      : Object.keys(deps).length
        ? 'npm install --no-audit --no-fund'
        : undefined
  }
  if (!install && python) {
    const pip = requirements !== undefined ? '-r requirements.txt' : '.'
    install = `python -m pip install ${pip}`
  }
  if (!overrides.install && dev.postCreateCommand !== undefined) {
    if (typeof dev.postCreateCommand !== 'string')
      throw new Error('Set --install for a structured postCreateCommand')
    install = [install, dev.postCreateCommand].filter(Boolean).join(' && ')
  }
  let start = overrides.start ?? stage?.start
  if (!start && script)
    start = `npm run ${script.name}${script.vitePort ? ` -- --host 0.0.0.0 --port ${port} --strictPort` : ''}`
  if (
    !start &&
    stack === 'django' &&
    (await Bun.file(join(root, 'manage.py')).exists())
  )
    start = `/data/.venv/bin/python manage.py runserver 0.0.0.0:${port}`
  if (!start && stack === 'flask')
    start = `/data/.venv/bin/python -m flask run --host 0.0.0.0 --port ${port}`
  if (!start && stack === 'fastapi') {
    const entry = (await Bun.file(join(root, 'main.py')).exists())
      ? 'main'
      : (await Bun.file(join(root, 'app/main.py')).exists())
        ? 'app.main'
        : undefined
    if (entry)
      start = `/data/.venv/bin/python -m uvicorn ${entry}:app --host 0.0.0.0 --port ${port}`
  }
  start ??= native?.start?.(port)
  if (!start)
    throw new Error(
      'Set --start to the repository command that serves its preview',
    )
  return {
    stack,
    from,
    port,
    install,
    start,
    python,
    shellProbe:
      !pkg &&
      !python &&
      from !== NODE_PROJECT_IMAGE &&
      from !== PYTHON_PROJECT_IMAGE,
    environment: (native?.env ?? {}) as Record<string, string>,
    workdir: !overrides.start && stage?.start ? stage.workdir : undefined,
  }
}
