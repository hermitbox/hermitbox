// SPDX-License-Identifier: AGPL-3.0-only
/** Import the tracked contents of one Git commit into a hermitbox sandbox. Inspect local files without running project code on the caller. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { downloadDir } from '../../sdk/typescript/src/local-files.ts'
import { PYTHON_PROJECT_IMAGE } from '../../templates/stacks/python/project.ts'
import { shellWord } from './repo-dockerfile.ts'
import { inferRepository } from './repo-inference.ts'
import { flags, publicClient } from './sandbox.ts'

export async function readRepository(source: string, scratch: string) {
  const remote = /^https:\/\//i.test(source)
  let address: URL
  if (remote) {
    address = new URL(source)
    if (address.username || address.password || address.search || address.hash)
      throw new Error(
        'Use a clean HTTPS URL or a local checkout for a private repository',
      )
  } else {
    const path = resolve(source)
    if (!(await stat(path)).isDirectory())
      throw new Error('Expected a local Git checkout or HTTPS URL')
    address = pathToFileURL(path)
  }
  const repo = join(scratch, 'source.git')
  const tree = join(scratch, 'tree')
  const allowed = [
    'PATH',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
  ]
  const env: Record<string, string> = {}
  for (const name of allowed)
    if (process.env[name]) env[name] = process.env[name] as string
  Object.assign(env, {
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: remote ? 'https' : 'file',
  })
  const run = (args: string[]) =>
    Bun.spawn(['git', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: scratch,
      env,
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
    })
  const clone = run([
    'clone',
    '--quiet',
    '--bare',
    '--depth=1',
    '--no-recurse-submodules',
    '--',
    address.href,
    repo,
  ])
  if ((await clone.exited) !== 0)
    throw new Error(
      'Could not read the Git repository. For a private source, use its local checkout',
    )
  const revision = run([
    '--git-dir',
    repo,
    'rev-parse',
    '--verify',
    'HEAD^{commit}',
  ])
  const commit = (await new Response(revision.stdout).text()).trim()
  if (
    (await revision.exited) !== 0 ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)
  )
    throw new Error('No committed source in this repository')
  const archive = run(['--git-dir', repo, 'archive', '--format=tar', commit])
  try {
    await downloadDir(archive.stdout, tree)
    if ((await archive.exited) !== 0)
      throw new Error('Could not read the committed files')
  } finally {
    archive.kill()
    await archive.exited
  }
  return { tree, commit }
}

/** Pick an HTTP readiness command that the selected runtime actually ships. */
export function repositoryPreviewCheck(
  plan: Awaited<ReturnType<typeof inferRepository>>,
  override?: string,
) {
  if (override) return ['sh', '-c', override]
  const probeUrl = `http://127.0.0.1:${plan.port}/`
  if (plan.shellProbe)
    return [
      'sh',
      '-c',
      `until wget -Y off -q -O /dev/null "${probeUrl}" || curl --noproxy '*' -fsS -o /dev/null "${probeUrl}"; do sleep 1; done`,
    ]
  if (plan.python || plan.from === PYTHON_PROJECT_IMAGE)
    return [
      'python',
      '-c',
      [
        'import time,urllib.request',
        'client = urllib.request.build_opener(urllib.request.ProxyHandler({}))',
        'while True:',
        ' try:',
        `  with client.open("${probeUrl}", timeout=2): break`,
        ' except OSError: time.sleep(0.25)',
      ].join('\n'),
    ]
  return [
    'node',
    '--input-type=module',
    '-e',
    [
      "import {setTimeout} from 'node:timers/promises';",
      `while(true){const r=await fetch("${probeUrl}",{redirect:"manual"}).catch(()=>null);`,
      'await r?.body?.cancel();if(r && r.status>=200 && r.status<400)break;await setTimeout(250)}',
    ].join('\n'),
  ]
}

/** The environment variable Vite's dev and preview servers add to
 * `server.allowedHosts` (Vite's `resolveServerOptions`). Without it, Vite
 * refuses a request whose Host it doesn't know, the preview's address
 * included, with 403 "Blocked request". */
export const VITE_ALLOWED_HOSTS = '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS'

/** The command an imported repository's sandbox starts its app with: in its
 * working directory, with the preview's host, which control sets in
 * `HERMITBOX_PREVIEW_HOST`, passed on to Vite and the frameworks built on it. */
export function repositoryStart(
  plan: Awaited<ReturnType<typeof inferRepository>>,
) {
  const activate = plan.python ? '. /data/.venv/bin/activate && ' : ''
  return `export ${VITE_ALLOWED_HOSTS}="$HERMITBOX_PREVIEW_HOST" && cd ${shellWord(plan.workdir ?? '/data/repo')} && ${activate}${plan.start}`
}

/** The flags `template from` reads. */
export const TEMPLATE_FROM_FLAGS = [
  '--image',
  '--port',
  '--install',
  '--start',
  '--units',
  '--check',
] as const
const flag = flags(TEMPLATE_FROM_FLAGS)

export async function templateFrom(args: string[]) {
  const source = args[0]
  if (!source || source.startsWith('-'))
    throw new Error(
      'Usage: hermitbox template from <repo> [--image <digest>] [--port <port>] [--install <command>] [--start <command>] [--units <units>] [--check <command>]',
    )
  const tmp = await mkdtemp(join(tmpdir(), 'hermitbox-import-'))
  try {
    const { tree, commit } = await readRepository(source, tmp)
    const port = flag.value(args, '--port')
    const plan = await inferRepository(tree, {
      image: flag.value(args, '--image'),
      port: port === undefined ? undefined : Number(port),
      install: flag.value(args, '--install'),
      start: flag.value(args, '--start'),
    })
    const requestedUnits = flag.value(args, '--units')
    const units =
      requestedUnits === undefined ? undefined : Number(requestedUnits)
    if (units !== undefined && (!Number.isSafeInteger(units) || units <= 0))
      throw new Error('--units must be a positive integer')
    const check = flag.value(args, '--check')
    const inferred = {
      commit,
      ...plan,
      ...(check ? { check } : {}),
      ...(units ? { units } : {}),
    }
    const signature = createHash('sha256')
      .update(JSON.stringify(inferred))
      .digest('hex')
      .slice(0, 16)
    const client = publicClient()
    const activate = plan.python ? '. /data/.venv/bin/activate && ' : ''
    const setup = plan.python ? ['python -m venv /data/.venv'] : []
    const template = await client.template({
      name: `repo-${signature}`,
      from: plan.from,
      isolation: 'container',
      units,
      workdir: '/data',
      copy: [[tree, 'repo']],
      // A runtime image's own home can be missing in the sandbox (npm's
      // cache goes there); /data is there and kept, as for native stacks.
      env: {
        HOME: '/data',
        ...plan.environment,
        PORT: String(plan.port),
        HOST: '0.0.0.0',
      },
      run: [
        ...setup,
        ...(plan.install
          ? [`cd /data/repo && ${activate}${plan.install}`]
          : []),
      ],
      start: repositoryStart(plan),
      preview: {
        port: plan.port,
        check: repositoryPreviewCheck(plan, check),
      },
    })
    const box = await client.sandbox({ template: template.id })
    return {
      inferred,
      id: box.id,
      template: template.id,
      previewUrl: box.previewUrl,
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
