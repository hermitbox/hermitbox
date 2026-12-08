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
const WRANGLER_PORT = 8787
const WRANGLER_VERSION = '4.169.0'
const WRANGLER_BIN = '/data/.hermitbox/wrangler/node_modules/.bin/wrangler'
const WRANGLER_CA_FILE = '/data/.hermitbox/ssl/cert.pem'
const WRANGLER_CA_SETUP = `node -e 'const fs=require("node:fs"),tls=require("node:tls");if(!fs.existsSync("${WRANGLER_CA_FILE}")){fs.mkdirSync("/data/.hermitbox/ssl",{recursive:true});fs.writeFileSync("${WRANGLER_CA_FILE}",tls.rootCertificates.join("\\n")+"\\n")}'`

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
type PackageStart = {
  name: string
  vitePort?: number
  wrangler?: true
  wranglerPort?: number
  wranglerIp?: string
  hasPort?: boolean
  hasIp?: boolean
  wranglerSetup?: string[]
  wranglerEnv?: string[]
  wranglerArgs?: string[]
  wranglerRewritable?: boolean
}

function shellWord(word: string) {
  return `'${word.replaceAll("'", "'\\''")}'`
}

function wranglerFlags(args: string[]) {
  let wranglerPort: number | undefined
  let wranglerIp: string | undefined
  let hasPort = false
  let hasIp = false
  const keptArgs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '--port' || arg === '-p') {
      hasPort = true
      const port = Number(args[i + 1])
      if (Number.isInteger(port) && port >= 1 && port <= 65535)
        wranglerPort = port
      i++
    } else if (arg.startsWith('--port=') || arg.startsWith('-p=')) {
      hasPort = true
      const port = Number(arg.slice(arg.indexOf('=') + 1))
      if (Number.isInteger(port) && port >= 1 && port <= 65535)
        wranglerPort = port
    } else if (arg === '--ip') {
      hasIp = true
      wranglerIp = args[i + 1]
      i++
    } else if (arg.startsWith('--ip=')) {
      hasIp = true
      wranglerIp = arg.slice('--ip='.length)
    } else {
      keptArgs.push(arg)
    }
  }
  return { wranglerPort, wranglerIp, hasPort, hasIp, wranglerArgs: keptArgs }
}

function packageStart(scripts: Package['scripts']): PackageStart | undefined {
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
    const last = chain[chain.length - 1].trim()
    const envMatch = /^((?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+)/.exec(last)
    const wranglerEnv = envMatch ? envMatch[1].trim().split(/\s+/) : []
    const invocation = (
      envMatch ? last.slice(envMatch[0].length) : last
    ).replace(
      /^(?:npx(?:\s+--no-install)?|npm\s+exec\s+--|(?:pnpm|yarn)\s+exec|bunx)\s+/,
      '',
    )
    const [program, ...args] = invocation.split(/\s+/)
    if (/^(?:(?:\.\/)?node_modules\/\.bin\/)?vite$/.test(program)) {
      if (
        args[0] === 'build' ||
        args[0] === 'optimize' ||
        args.some((arg) => ['--help', '-h', '--version', '-v'].includes(arg))
      )
        continue
      return { name, vitePort: args[0] === 'preview' ? 4173 : VITE_PORT }
    }
    if (
      /^(?:(?:\.\/)?node_modules\/\.bin\/)?wrangler$/.test(program) &&
      args[0] === 'dev' &&
      !args.some((arg) => ['--help', '-h', '--version', '-v'].includes(arg))
    ) {
      const rewritable = !/['"\\`$()#]/.test(command)
      return {
        name,
        wrangler: true,
        wranglerSetup: chain.slice(0, -1).map((part) => part.trim()),
        wranglerEnv,
        wranglerRewritable: rewritable,
        ...wranglerFlags(args.slice(1)),
      }
    }
    return { name }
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

function wranglerConfigPort(
  wranglerJsonc: string | undefined,
  wranglerJson: string | undefined,
  wranglerToml: string | undefined,
) {
  const text = wranglerJsonc ?? wranglerJson ?? wranglerToml
  if (text === undefined) return undefined
  const parsed = (
    wranglerJsonc !== undefined || wranglerJson !== undefined
      ? Bun.JSONC.parse(text)
      : Bun.TOML.parse(text)
  ) as { dev?: { port?: unknown } } | null
  const candidate = parsed?.dev?.port
  return typeof candidate === 'number' &&
    Number.isInteger(candidate) &&
    candidate >= 1 &&
    candidate <= 65535
    ? candidate
    : undefined
}

export async function inferRepository(root: string, overrides: Overrides = {}) {
  const [
    pkgText,
    pyText,
    requirements,
    devText,
    rootDev,
    docker,
    wranglerJsonc,
    wranglerJson,
    wranglerToml,
  ] = await Promise.all(
    [
      'package.json',
      'pyproject.toml',
      'requirements.txt',
      '.devcontainer/devcontainer.json',
      '.devcontainer.json',
      'Dockerfile',
      'wrangler.jsonc',
      'wrangler.json',
      'wrangler.toml',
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
  const hasWranglerConfig =
    wranglerJsonc !== undefined ||
    wranglerJson !== undefined ||
    wranglerToml !== undefined
  const python =
    !pkg &&
    !hasWranglerConfig &&
    (pyText !== undefined || requirements !== undefined)
  const native =
    pkg || python || hasWranglerConfig
      ? undefined
      : await nativeRepository(root, (name) => manifest(root, name))
  if (
    !pkg &&
    !hasWranglerConfig &&
    !python &&
    !native &&
    !docker &&
    !dev.image &&
    !overrides.image
  )
    throw new Error(
      'Could not infer a runtime. Provide --image, --port and --start',
    )
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
  const script = packageStart(pkg?.scripts)
  const isWrangler = Boolean(script?.wrangler || (hasWranglerConfig && !script))
  const pythonDeps = pyText
    ? (Bun.TOML.parse(pyText) as { project?: { dependencies?: string[] } })
    : {}
  const depText = [
    ...(pythonDeps.project?.dependencies ?? []),
    requirements ?? '',
  ]
    .join('\n')
    .toLowerCase()
  const stack = isWrangler
    ? 'wrangler'
    : pkg
      ? (['next', 'vue', 'react', 'fastify', 'express', 'hono', 'vite'].find(
          (name) => name in deps,
        ) ?? 'node')
      : python
        ? (['fastapi', 'django', 'flask'].find((name) =>
            new RegExp(`(?:^|\\n)${name}\\b`).test(depText),
          ) ?? 'python')
        : (native?.stack ?? 'container')
  const wranglerDefaultPort = isWrangler
    ? (script?.wranglerPort ??
      wranglerConfigPort(wranglerJsonc, wranglerJson, wranglerToml) ??
      WRANGLER_PORT)
    : undefined
  const port =
    overrides.port ??
    Number(
      dev.forwardPorts?.find((value) => typeof value === 'number') ??
        stage?.port ??
        script?.vitePort ??
        wranglerDefaultPort ??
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
  if (isWrangler && overrides.install === undefined) {
    const setup = [WRANGLER_CA_SETUP]
    if (!('wrangler' in deps))
      setup.push(
        `{ test -x ${WRANGLER_BIN} || npm install --no-audit --no-fund --prefix /data/.hermitbox/wrangler wrangler@${WRANGLER_VERSION}; }`,
      )
    install = [install, ...setup].filter(Boolean).join(' && ')
  }
  if (!overrides.install && dev.postCreateCommand !== undefined) {
    if (typeof dev.postCreateCommand !== 'string')
      throw new Error('Set --install for a structured postCreateCommand')
    install = [install, dev.postCreateCommand].filter(Boolean).join(' && ')
  }
  let start = overrides.start ?? stage?.start
  if (!start && script) {
    if (script.vitePort) {
      start = `npm run ${script.name} -- --host 0.0.0.0 --port ${port} --strictPort`
    } else if (script.wrangler) {
      const conflictingIp = script.hasIp && script.wranglerIp !== '0.0.0.0'
      const conflictingPort = script.hasPort && script.wranglerPort !== port
      if ('wrangler' in deps && !conflictingIp && !conflictingPort) {
        const extra = [
          ...(script.hasIp ? [] : ['--ip', '0.0.0.0']),
          ...(script.hasPort ? [] : ['--port', String(port)]),
        ]
        start = extra.length
          ? `npm run ${script.name} -- ${extra.join(' ')}`
          : `npm run ${script.name}`
      } else {
        if (!script.wranglerRewritable)
          throw new Error(
            'Set --start to the repository command that serves its preview',
          )
        const local = 'wrangler' in deps
        const setup = script.wranglerSetup ?? []
        const envVars = script.wranglerEnv ?? []
        const wranglerCmd = (bin: string) =>
          [
            bin,
            'dev',
            ...(script.wranglerArgs ?? []),
            '--ip',
            '0.0.0.0',
            '--port',
            String(port),
          ].join(' ')
        if (setup.length || envVars.length) {
          const envPrefix = envVars.length ? `env ${envVars.join(' ')} ` : ''
          // Setup may change directory (`cd worker && ...`), so the package's
          // binaries are resolved against the repository root before it runs.
          const pathPrefix =
            setup.length && local
              ? ['export PATH="$PWD/node_modules/.bin:$PATH"']
              : []
          const bin = !local
            ? WRANGLER_BIN
            : setup.length
              ? 'wrangler'
              : './node_modules/.bin/wrangler'
          const chain = [
            ...pathPrefix,
            ...setup,
            `exec ${envPrefix}${wranglerCmd(bin)}`,
          ].join(' && ')
          start = `sh -c ${shellWord(chain)}`
        } else {
          start = wranglerCmd(
            local ? './node_modules/.bin/wrangler' : WRANGLER_BIN,
          )
        }
      }
    } else {
      start = `npm run ${script.name}`
    }
  }
  if (!start && isWrangler) {
    const wranglerBin =
      'wrangler' in deps ? './node_modules/.bin/wrangler' : WRANGLER_BIN
    start = `${wranglerBin} dev --ip 0.0.0.0 --port ${port}`
  }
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
      !isWrangler &&
      !python &&
      from !== NODE_PROJECT_IMAGE &&
      from !== PYTHON_PROJECT_IMAGE,
    environment: {
      ...(native?.env ?? {}),
      ...(isWrangler
        ? {
            WRANGLER_SEND_METRICS: 'false',
            XDG_CONFIG_HOME: '/data/.hermitbox/config',
            ...(overrides.install === undefined
              ? { SSL_CERT_FILE: WRANGLER_CA_FILE }
              : {}),
          }
        : {}),
    } as Record<string, string>,
    workdir: !overrides.start && stage?.start ? stage.workdir : undefined,
  }
}
