// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A pushed commit, made into a running preview in a Hermitbox sandbox. The
 * first push of a remote makes a sandbox from the image Hermitbox's detection
 * chose; each push after it forks the last preview's snapshot, so installed
 * dependencies come with it, and rewrites the files, unless the commit now
 * runs in another image, which makes a fresh sandbox. Either way the files go
 * to `/data/repo`, the install runs once, a build where the plan has one, and
 * the app starts when the sandbox's entrypoint sees the build it waits for.
 *
 * It is not for limits, names or Git: the caller has admitted the push and
 * holds the commit's files.
 */

import { type Hermitbox, HermitboxError, type Sandbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import {
  MINUTE_MS,
  MINUTE_S,
  SECOND_MS,
} from '../../../control/src/durations.ts'
import { INTERNAL_HOST } from './backend.ts'
import type { Plan } from './infer.ts'
import type { Limits } from './limits.ts'

/** Where the commit's files go, and the folder the sandbox keeps its build
 * state in (the build it has, the start command, package caches): in the
 * data directory, which a snapshot keeps, by the names file writes take. */
const DATA = '/data'
const REPO_NAME = 'repo'
const STATE_NAME = '.push'
const REPO = `${DATA}/${REPO_NAME}`
const STATE = `${DATA}/${STATE_NAME}`

/** Folders an install fills that a fork keeps, so the next install only adds
 * what changed. Everything else under `/data/repo` is the commit's. */
const KEPT = [
  'node_modules',
  '.venv',
  'vendor',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
]

/** The package registries a preview may reach while it installs and runs,
 * and nothing else. */
export const REGISTRIES = [
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'proxy.golang.org',
  'sum.golang.org',
  'index.crates.io',
  'static.crates.io',
  'rubygems.org',
  'index.rubygems.org',
  'repo.packagist.org',
  'repo.maven.apache.org',
  'api.nuget.org',
]

/** The font hosts a Next.js build reaches: `next/font/google`, which
 * create-next-app's layout uses, downloads its fonts while it builds. */
export const FONTS = ['fonts.googleapis.com', 'fonts.gstatic.com']

/** The longest an install may take. */
const INSTALL_S = 10 * MINUTE_S
/** The longest an app may take to answer after its install. */
const START_MS = 3 * MINUTE_MS

/** The port TLS listens on (RFC 2818), the one an edge answers HTTPS at. */
const HTTPS_PORT = 443

/** The label every preview sandbox carries, so the live ones can be
 * counted, the one each visitor's copy carries, and the one naming its
 * remote. */
export const PREVIEW_LABEL = { 'push.demo': 'preview' }
export const COPY_LABEL = { 'push.demo': 'copy' }
const REMOTE_LABEL = 'push.remote'
/** The label carrying the gate's token for the place a copy was made in,
 * so the gate knows the copy as soon as Hermitbox lists it. */
export const HOLD_LABEL = 'push.hold'

export type Built = {
  sandbox: string
  /** The sandbox's own public address at the host's edge. */
  origin: string
  ms: {
    sandbox: number
    files: number
    install: number
    build: number
    ready: number
  }
}

/** The entrypoint: wait until the build this sandbox was made for is in
 * place, then run the app's start command from the state folder. A fork
 * starts with its source's files, so it waits for its own build, not that
 * one. */
const ENTRYPOINT = [
  'sh',
  '-c',
  `until [ "$(cat ${STATE}/built 2>/dev/null)" = "$PUSH_BUILD" ]; do sleep 0.2; done; exec sh ${STATE}/start.sh`,
]

function shellWord(word: string) {
  return `'${word.replaceAll("'", "'\\''")}'`
}

/** The hosts a Vite app is told to answer: the edge's domain the
 * sandboxes' own addresses end in. */
export function allowedHosts(env: {
  PUSH_EDGE_DOMAIN?: string
  HERMITBOX_API_URL?: string
}) {
  if (env.PUSH_EDGE_DOMAIN) return `.${env.PUSH_EDGE_DOMAIN}`
  if (env.HERMITBOX_API_URL) {
    return `.${new URL(env.HERMITBOX_API_URL).hostname}`
  }
  return INTERNAL_HOST
}

/** What a sandbox of a version needs from its plan to run: the port it
 * answers on and its environment. A version keeps it, so a copy can be made
 * without inferring the commit again. */
export type Run = Pick<Plan, 'port' | 'environment'>

/** What every preview sandbox is made with, first or fork. */
function made(
  remote: string,
  build: string,
  plan: Run,
  limits: Limits,
  allowedHosts: string,
) {
  return {
    ...running(build, plan, allowedHosts),
    labels: { ...PREVIEW_LABEL, [REMOTE_LABEL]: remote },
    units: limits.units,
    // A preview doesn't sleep, which keeps its memory: the remote's alarm
    // stops it after `idleS` without a request instead. A fork keeps its
    // source's idle sleep unless given another, and none can be cleared,
    // so it is a day's, which the alarm's stop always comes before.
    idle: limits.keepS,
    ttl: limits.keepS,
  }
}

/** The states of a preview or a copy that hold memory, the ones the
 * limits count. */
export const LIVE_STATES = new Set(['starting', 'running', 'restoring'])

/** What a preview and a visitor's copy share: the app, its port, its
 * environment and the registries it may reach. */
function running(build: string, plan: Run, allowedHosts: string) {
  return {
    entrypoint: ENTRYPOINT,
    workdir: DATA,
    egress: { allow: [...REGISTRIES, ...FONTS] },
    ports: [
      {
        name: 'web',
        port: plan.port,
        audience: 'public' as const,
        front: 'http' as const,
      },
    ],
    env: {
      HOME: `${STATE}/home`,
      NPM_CONFIG_CACHE: `${STATE}/npm`,
      PIP_CACHE_DIR: `${STATE}/pip`,
      ...plan.environment,
      PORT: String(plan.port),
      HOST: '0.0.0.0',
      // Vite answers only the hosts it knows: the preview's own address.
      __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: allowedHosts,
      PUSH_BUILD: build,
    },
  }
}

/** The commands that install, build and start the app, as `template from`
 * runs them: Python's in a virtual environment of the sandbox's own. `serve`
 * starts what the build made, `start` the app without it. */
function commands(plan: Plan) {
  const activate = plan.python ? '. /data/.venv/bin/activate && ' : ''
  const setup = plan.python
    ? 'test -x /data/.venv/bin/python || python -m venv /data/.venv'
    : 'true'
  const workdir = shellWord(plan.workdir ?? REPO)
  const run = (command: string) => `cd ${workdir} && ${activate}exec ${command}`
  return {
    install: `${setup} && cd ${REPO} && ${activate}${plan.install ?? 'true'}`,
    build: plan.build && `cd ${workdir} && ${activate}${plan.build}`,
    start: run(plan.start),
    serve: plan.serve && run(plan.serve),
  }
}

/** The last line a failed step printed, short enough for one line of Git's. */
function lastLine(output: string) {
  const lines = output.trim().split('\n')
  return (lines.at(-1) ?? '').trim().slice(0, 200)
}

async function writeFiles(box: Sandbox, files: Map<string, Uint8Array>) {
  const keep = KEPT.map((name) => `! -name ${shellWord(name)}`).join(' ')
  const clear = await box.run([
    'sh',
    '-c',
    `mkdir -p ${REPO} ${STATE}/home && find ${REPO} -mindepth 1 -maxdepth 1 ${keep} -exec rm -rf {} +`,
  ])
  if (clear.code !== 0)
    throw new Error(`Could not clear the old files: ${clear.stderr}`)
  const folders = new Set<string>()
  for (const path of files.keys()) {
    const slash = path.lastIndexOf('/')
    if (slash > 0) folders.add(`${REPO}/${path.slice(0, slash)}`)
  }
  if (folders.size) {
    const made = await box.run(['mkdir', '-p', ...folders])
    if (made.code !== 0)
      throw new Error(`Could not make folders: ${made.stderr}`)
  }
  // A handful at a time: each is one request to the sandbox's agent.
  const queue = [...files]
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        await box.write(`${REPO_NAME}/${next[0]}`, next[1])
    }),
  )
}

/** Installs, then lets the entrypoint start the app, and waits until its
 * port answers through the host's edge. `say` gets one line per step. */
async function finish(
  box: Sandbox,
  build: string,
  plan: Plan,
  say: (line: string) => void,
  ms: Built['ms'],
  fetcher: typeof fetch = fetch,
) {
  const { install, build: make, start, serve } = commands(plan)
  let at = Date.now()
  const installed = await ticking(
    say,
    'installing',
    box.run(['sh', '-c', install], { timeout: INSTALL_S }),
  )
  ms.install = Date.now() - at
  if (installed.code !== 0)
    throw new Error(
      `The install failed (${plan.install}):\n${(installed.stderr || installed.stdout).slice(-1500)}`,
    )
  say(`installed in ${seconds(ms.install)}`)
  let starts = start
  if (make && serve) {
    at = Date.now()
    const made = await ticking(
      say,
      'building',
      box.run(['sh', '-c', make], { timeout: INSTALL_S }),
    )
    ms.build = Date.now() - at
    if (made.code === 0) {
      starts = serve
      say(`built in ${seconds(ms.build)}`)
    } else {
      say(
        `the build failed (${plan.build}), so the preview runs ${plan.start} instead: ${lastLine(made.stderr || made.stdout)}`,
      )
    }
  }
  await box.write(`${STATE_NAME}/start.sh`, `${starts}\n`)
  await box.write(`${STATE_NAME}/built`, build)
  at = Date.now()
  const origin = await originOf(box)
  await answering(origin, START_MS, fetcher)
  ms.ready = Date.now() - at
  say(`started in ${seconds(ms.ready)}`)
  return origin
}

/** The sandbox's public address at the edge, for its one port: plain HTTP
 * on 80, TLS on 443, or a full internal/path URL when present on `host`. */
export async function originOf(box: Sandbox) {
  const [web] = await box.endpoints()
  if (!web) throw new Error('The sandbox has no public address')
  if (web.host && /^https?:\/\//i.test(web.host)) {
    return new URL(web.host).toString().replace(/\/$/, '')
  }
  if (!web.hostname) throw new Error('The sandbox has no public address')
  const url = new URL(`http://${web.hostname}`)
  if (web.publicPort === HTTPS_PORT) url.protocol = 'https:'
  else if (web.publicPort) url.port = String(web.publicPort)
  return url.origin
}

/** Until the app answers anything but the edge's own "nothing listening". */
async function answering(
  origin: string,
  withinMs: number,
  fetcher: typeof fetch = fetch,
) {
  const until = Date.now() + withinMs
  for (;;) {
    const response = await fetcher(origin, { redirect: 'manual' }).catch(
      () => undefined,
    )
    await response?.body?.cancel()
    if (response && response.status < 500) return
    if (Date.now() > until)
      throw new Error('The app never answered on its port')
    await new Promise((resolve) => setTimeout(resolve, SECOND_MS / 2))
  }
}

/** How often a long step says it is still going, so nothing between Git
 * and the Worker closes a quiet connection. */
const TICK_MS = 10 * SECOND_MS

/** Runs `step`, saying every `TICK_MS` that it is still going. */
export async function ticking<T>(
  say: (line: string) => void,
  what: string,
  step: Promise<T>,
) {
  const started = Date.now()
  const timer = setInterval(
    () => say(`  ${what} ${seconds(Date.now() - started)}`),
    TICK_MS,
  )
  try {
    return await step
  } finally {
    clearInterval(timer)
  }
}

export function seconds(ms: number) {
  return `${(ms / SECOND_MS).toFixed(1)} s`
}

/** The first preview of a remote: a sandbox from the detected image. */
export async function firstPreview(
  hb: Hermitbox,
  remote: string,
  build: string,
  plan: Plan,
  files: Map<string, Uint8Array>,
  limits: Limits,
  allowedHosts: string,
  say: (line: string) => void,
  onSandbox: (sandbox: string) => Promise<void> = async () => undefined,
  fetcher: typeof fetch = fetch,
): Promise<Built> {
  const ms = { sandbox: 0, files: 0, install: 0, build: 0, ready: 0 }
  let at = Date.now()
  const box = await hb.sandbox({
    image: plan.from,
    isolation: 'container',
    ...made(remote, build, plan, limits, allowedHosts),
  })
  ms.sandbox = Date.now() - at
  say(`made a sandbox in ${seconds(ms.sandbox)}`)
  try {
    await onSandbox(box.id)
    at = Date.now()
    await writeFiles(box, files)
    ms.files = Date.now() - at
    const origin = await finish(box, build, plan, say, ms, fetcher)
    return { sandbox: box.id, origin, ms }
  } catch (error) {
    await box.delete().catch(() => undefined)
    throw error
  }
}

/** Whether the last preview's sandbox is still on this host. A preview made on another host
 * (before the demo moved hosts) or one already deleted is not, so the next push makes a fresh
 * preview instead of forking one this host has never had. */
export async function stillHere(hb: Pick<Hermitbox, 'sandbox'>, id: string) {
  try {
    await hb.sandbox(id, { wake: false })
    return true
  } catch (error) {
    if (
      error instanceof HermitboxError &&
      error.status === StatusCodes.NOT_FOUND
    )
      return false
    throw error
  }
}

/** The version a push's preview forks, or none and why. A fork keeps its
 * source's image, so the last version is forked only when it was made from
 * the image this commit runs in, and only while this host still has it. */
export async function forkSource<V extends { sandbox: string; image?: string }>(
  hb: Pick<Hermitbox, 'sandbox'>,
  previous: V | undefined,
  plan: Pick<Plan, 'from'>,
): Promise<{ last?: V; why?: string }> {
  if (!previous) return {}
  if (previous.image !== plan.from)
    return { why: 'this commit runs in another image; making a fresh preview' }
  if (!(await stillHere(hb, previous.sandbox)))
    return {
      why: 'the last preview is gone from this host; making a fresh one',
    }
  return { last: previous }
}

/** The next preview: a fork of the last one's snapshot, with the new files. */
export async function nextPreview(
  hb: Hermitbox,
  remote: string,
  build: string,
  from: string,
  plan: Plan,
  files: Map<string, Uint8Array>,
  limits: Limits,
  allowedHosts: string,
  say: (line: string) => void,
  onSandbox: (sandbox: string) => Promise<void> = async () => undefined,
  fetcher: typeof fetch = fetch,
): Promise<Built> {
  const ms = { sandbox: 0, files: 0, install: 0, build: 0, ready: 0 }
  let at = Date.now()
  const source = await hb.sandbox(from, { wake: false })
  const snapshot = await source.snapshot()
  const box = await snapshot.fork(
    made(remote, build, plan, limits, allowedHosts),
  )
  ms.sandbox = Date.now() - at
  say(`forked the last preview in ${seconds(ms.sandbox)}, its packages with it`)
  try {
    await onSandbox(box.id)
    at = Date.now()
    await writeFiles(box, files)
    ms.files = Date.now() - at
    const origin = await finish(box, build, plan, say, ms, fetcher)
    return { sandbox: box.id, origin, ms }
  } catch (error) {
    await box.delete().catch(() => undefined)
    throw error
  }
}

/** A saved copy of a version's data directory, which every visitor's copy of
 * it is made from. A running preview restarts for it. */
export async function snapshotOf(hb: Hermitbox, sandbox: string) {
  const source = await hb.sandbox(sandbox, { wake: false })
  return (await source.snapshot()).id
}

/** A visitor's own copy of a version: a fork of its snapshot (or of a
 * moment's), the same app on the same port. Its idle sleep would keep its
 * memory, so the remote's alarm stops it first. Made stopped,
 * it waits in the pool and costs only its files. */
export async function copyFrom(
  hb: Hermitbox,
  snapshot: string,
  remote: string,
  build: string,
  run: Run,
  limits: Limits,
  allowedHosts: string,
  start: boolean,
  hold?: string,
) {
  return hb.sandbox({
    snapshot,
    ...running(build, run, allowedHosts),
    labels: {
      ...COPY_LABEL,
      [REMOTE_LABEL]: remote,
      ...(hold ? { [HOLD_LABEL]: hold } : {}),
    },
    units: limits.copyUnits,
    // A fork keeps its source's idle sleep unless given another, and none
    // can be cleared: a day's, which the alarm's stop always comes before.
    idle: limits.keepS,
    ttl: limits.keepS,
    start,
  })
}
