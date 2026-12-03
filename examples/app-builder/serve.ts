// SPDX-License-Identifier: Apache-2.0
/** The app builder's web server: the page, and the small JSON and event-stream API the page
 * calls. It listens on this machine's loopback address, or, hosted, where hosting.ts says and
 * behind its password. `bun examples/app-builder/serve.ts`
 * starts it with the Hermitbox the installer set up and the agent whose key is in the
 * environment (agents.ts). Not for building, history or inspection, which it hands to
 * project.ts and inspect.ts.
 * Parts (`./`): `agents.ts`, `project.ts`, `store.ts`, `inspect.ts`, `hosting.ts`, `public/` (the page),
 * `sandbox/` (the scripts that run inside a project's sandbox). */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Duration, Hermitbox, HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { type AgentName, chooseAgent } from './agents.ts'
import { hosting, refuseUnsigned } from './hosting.ts'
import {
  database,
  exportGit,
  live,
  reachability,
  remoteRefusal,
  status,
} from './inspect.ts'
import { Builder, type Event } from './project.ts'

const PAGE = ['index.html', 'app.js', 'style.css']
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
}

export type AppBuilderOptions = {
  hb?: Hermitbox
  agent?: AgentName
  keys?: Record<string, string>
  statePath?: string
  port?: number
  idle?: Duration
  env?: Record<string, string | undefined>
}

function answer(value: unknown, status: number = StatusCodes.OK) {
  return Response.json(value, { status })
}
function failure(error: unknown) {
  const status =
    error instanceof HermitboxError &&
    error.status >= StatusCodes.BAD_REQUEST &&
    error.status < StatusCodes.INTERNAL_SERVER_ERROR
      ? error.status
      : StatusCodes.BAD_GATEWAY
  return answer(
    {
      error: {
        code: error instanceof HermitboxError ? error.code : 'failed',
        message: error instanceof Error ? error.message : String(error),
      },
    },
    status,
  )
}
async function body(request: Request) {
  return (await request.json().catch(() => ({}))) as Record<string, unknown>
}
function events(
  builder: Builder,
  id: string,
  withLogs: boolean,
  request: Request,
) {
  const project = builder.get(id)
  const stop = new AbortController()
  request.signal.addEventListener('abort', () => stop.abort())
  const stream = new ReadableStream<string>({
    async start(controller) {
      const send = (event: Event | { type: string; data: unknown }) => {
        if (!stop.signal.aborted)
          controller.enqueue(`data: ${JSON.stringify(event)}\n\n`)
      }
      const unlisten = builder.listen(id, send)
      stop.signal.addEventListener('abort', () => {
        unlisten()
        controller.close()
      })
      const box = await builder.hb.sandbox(project.sandbox, { wake: false })
      // Metrics come from control and never wake the sandbox; logs come from inside it, so they
      // are followed only while the page asks for them.
      if (withLogs) await live(box, stop.signal, send)
      else
        for await (const sample of box.top({
          follow: true,
          signal: stop.signal,
        }))
          send({ type: 'metrics', data: sample })
    },
  })
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
    },
  })
}

export function startAppBuilder(options: AppBuilderOptions = {}) {
  const place = hosting(options.env ?? process.env, options.port)
  const chosen =
    options.agent === undefined
      ? chooseAgent(process.env)
      : { agent: options.agent, keys: options.keys ?? {} }
  const hb = options.hb ?? new Hermitbox()
  const state =
    options.statePath ??
    process.env.APP_BUILDER_STATE ??
    join(
      process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
      'hermitbox-app-builder',
      'projects.json',
    )
  const builder = new Builder(
    hb,
    chosen.agent,
    chosen.keys,
    state,
    options.idle ??
      (process.env.APP_BUILDER_IDLE as Duration | undefined) ??
      '5m',
  )
  const bundles = new Map<string, string>()
  let origin = ''
  const route = async (request: Request, url: URL) => {
    // Only this page may drive the builder: another site's page, or a name rebound to loopback,
    // is refused before anything runs.
    if (url.host !== new URL(origin).host)
      return answer({}, StatusCodes.MISDIRECTED_REQUEST)
    const unsigned = refuseUnsigned(request, place.password)
    if (unsigned) return unsigned
    const from = request.headers.get('origin')
    if (
      request.method !== 'GET' &&
      ((from && from !== new URL(origin).origin) ||
        !request.headers.get('content-type')?.startsWith('application/json'))
    )
      return answer({}, StatusCodes.FORBIDDEN)
    const [, api, collection, id, verb] = url.pathname.split('/')
    if (api !== 'api') {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      if (!PAGE.includes(file))
        return new Response(null, { status: StatusCodes.NOT_FOUND })
      return new Response(
        Bun.file(new URL(`./public/${file}`, import.meta.url)),
        {
          headers: {
            'content-type': TYPES[file.split('.').pop() ?? ''] ?? 'text/plain',
          },
        },
      )
    }
    if (collection === 'config') return answer({ agent: builder.agent })
    if (collection !== 'projects') return answer({}, StatusCodes.NOT_FOUND)
    const post = request.method === 'POST'
    if (!id) {
      if (!post) {
        const owner = url.searchParams.get('owner')
        return answer(
          builder.store.all().filter((p) => !owner || p.owner === owner),
        )
      }
      const { owner, name } = await body(request)
      if (typeof owner !== 'string' || !owner.trim())
        return answer(
          { error: { message: 'Say who you are' } },
          StatusCodes.BAD_REQUEST,
        )
      return answer(
        await builder.create(
          owner.trim(),
          String(name || 'Untitled app').slice(0, 80),
        ),
        StatusCodes.CREATED,
      )
    }
    const project = builder.get(id)
    if (!verb) return answer({ ...project, status: await status(hb, project) })
    if (verb === 'events')
      return events(builder, id, url.searchParams.has('logs'), request)
    if (verb === 'turns' && post) {
      const { prompt } = await body(request)
      if (typeof prompt !== 'string' || !prompt.trim())
        return answer(
          { error: { message: 'Say what to build' } },
          StatusCodes.BAD_REQUEST,
        )
      if (builder.building(id))
        return answer(
          { error: { message: 'This app is already building' } },
          StatusCodes.CONFLICT,
        )
      // The page follows the turn on its event stream; a failure is one of its events.
      builder.turn(id, prompt.trim().slice(0, 4000)).catch(() => undefined)
      return answer({ started: true }, StatusCodes.ACCEPTED)
    }
    const { version, remote } = post ? await body(request) : {}
    if (verb === 'restore' && post)
      return answer(await builder.restore(id, Number(version)))
    if (verb === 'fork' && post)
      return answer(
        await builder.fork(id, Number(version)),
        StatusCodes.CREATED,
      )
    if (verb === 'sleep' && post)
      return answer({ state: await builder.sleep(id) })
    if (verb === 'wake' && post) {
      await builder.awake(project)
      return answer(builder.get(id))
    }
    if (verb === 'database')
      return answer(await database(await builder.awake(project)))
    if (verb === 'reach')
      return answer(await reachability(await builder.awake(project)))
    if (verb === 'export' && post) {
      const refused =
        typeof remote === 'string' && remote ? remoteRefusal(remote) : undefined
      if (refused)
        return answer({ error: { message: refused } }, StatusCodes.BAD_REQUEST)
      const done = await exportGit(
        await builder.awake(project),
        project,
        typeof remote === 'string' && remote ? remote : undefined,
      )
      bundles.set(id, done.bundle)
      return answer({
        commit: done.commit,
        pushed: done.pushed,
        bundle: `/api/projects/${id}/bundle`,
      })
    }
    if (verb === 'bundle' && bundles.has(id))
      return new Response(Bun.file(bundles.get(id) ?? ''), {
        headers: {
          'content-disposition': 'attachment; filename="project.bundle"',
        },
      })
    return answer({}, StatusCodes.NOT_FOUND)
  }
  const server = Bun.serve({
    hostname: place.hostname,
    port: place.port,
    idleTimeout: 0,
    fetch: (request) => route(request, new URL(request.url)).catch(failure),
  })
  origin = place.publicUrl?.href ?? server.url.href
  return { builder, url: origin, stop: () => server.stop(true) }
}

if (import.meta.main) {
  const { url, builder } = startAppBuilder()
  console.log(`The app builder is at ${url} (agent: ${builder.agent})`)
}
