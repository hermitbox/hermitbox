// SPDX-License-Identifier: Apache-2.0
/** The app builder's web server: the page, and the small JSON and event-stream API the page
 * calls. It listens on this machine's loopback address, or, hosted, where hosting.ts says and
 * behind its password. `bun examples/app-builder/serve.ts`
 * starts it with the Hermitbox the installer set up and the agent whose key is in the
 * environment (agents.ts). Not for building, history or inspection, which it hands to
 * project.ts and inspect.ts.
 * Parts (`./`): `agents.ts`, `project.ts`, `store.ts`, `inspect.ts`, `hosting.ts`, `public.ts`,
 * `public/` (the page), `host/` (a server of its own),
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
import {
  Allowance,
  clientAddress,
  freeBytes,
  limits,
  verifyTurnstile,
  visitorAgent,
} from './public.ts'

/** How often apps past their lifetime are looked for. */
const SWEEP_MS = 30_000

const PAGE = [
  'index.html',
  'app.js',
  'console.css',
  'builder.css',
  'og.png',
  'fonts/Redaction50-Regular.woff2',
  'fonts/Redaction50-Bold.woff2',
  'fonts/SchibstedGrotesk-Variable.woff2',
  'fonts/DepartureMono-Regular.woff2',
]
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  png: 'image/png',
  woff2: 'font/woff2',
}

/** No other page may frame the builder, so none can lay a decoy over its buttons. */
export const UNFRAMED = {
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
}

/** The page's scripts and styles, which index.html names by their content's hash. */
const VERSIONED = ['app.js', 'console.css', 'builder.css']

/** index.html as served: each script and style named `file?v=<hash>` and the card image's full
 * address. */
export async function page(origin: string) {
  const read = (file: string) =>
    Bun.file(new URL(`./public/${file}`, import.meta.url))
  let html = await read('index.html').text()
  for (const file of VERSIONED) {
    const hash = new Bun.CryptoHasher('sha256')
      .update(await read(file).arrayBuffer())
      .digest('hex')
      .slice(0, 12)
    html = html.replaceAll(`"${file}"`, `"${file}?v=${hash}"`)
  }
  return html.replaceAll(
    'content="og.png"',
    `content="${new URL('og.png', origin).href}"`,
  )
}

/** How long a call took, in whole milliseconds, for the page to print beside what it did. */
async function timed<T>(call: () => Promise<T>) {
  const started = performance.now()
  const value = await call()
  return { value, ms: Math.round(performance.now() - started) }
}

export type AppBuilderOptions = {
  hb?: Hermitbox
  agent?: AgentName
  keys?: Record<string, string>
  statePath?: string
  port?: number
  idle?: Duration
  env?: Record<string, string | undefined>
  /** Turnstile's check, replaceable in tests. */
  verify?: typeof verifyTurnstile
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
  const env = options.env ?? process.env
  const place = hosting(env, options.port)
  const open = limits(env)
  const verify = options.verify ?? verifyTurnstile
  const allowance = open.perAddress ? new Allowance(open.perAddress) : undefined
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
    {
      units: open.units,
      egress: open.egress,
      lifetimeMinutes: open.lifetimeMinutes,
      label: env.APP_BUILDER_LABEL?.trim() || undefined,
    },
  )
  const sweeping = open.lifetimeMinutes
    ? setInterval(() => builder.sweep().catch(() => undefined), SWEEP_MS)
    : undefined
  /** A place for a new sandbox (an app or a fork), held until it is made, or the answer that
   * refuses one the limits don't allow or a visitor Turnstile didn't pass. */
  const admit = async (
    address: string,
    token: unknown,
  ): Promise<{ place: string } | { refused: Response }> => {
    const refuse = (message: string, status: number) => ({
      refused: answer({ error: { message } }, status),
    })
    if (
      open.turnstile &&
      !(await verify(open.turnstile.secret, token, address))
    )
      return refuse(
        'The check that you are a person failed; try again',
        StatusCodes.FORBIDDEN,
      )
    // From here to the reservation nothing waits, so concurrent requests can't all pass the cap.
    if (open.minFreeBytes && freeBytes(builder.store.path) < open.minFreeBytes)
      return refuse(
        'There is no room for a new app right now; try again in a few minutes',
        StatusCodes.SERVICE_UNAVAILABLE,
      )
    const place = builder.reserve(open.maxProjects)
    if (!place) {
      const soonest = builder.nextFree()
      return refuse(
        `This server builds ${open.maxProjects} apps at a time and all of them are taken; ${soonest === undefined ? 'try again in a few minutes' : `the next place frees in ${soonest} min`}`,
        StatusCodes.SERVICE_UNAVAILABLE,
      )
    }
    if (allowance && !allowance.take(address)) {
      builder.release(place)
      return refuse(
        `Each visitor makes at most ${open.perAddress} apps an hour`,
        StatusCodes.TOO_MANY_REQUESTS,
      )
    }
    return { place }
  }
  const bundles = new Map<string, string>()
  let origin = ''
  const route = async (request: Request, url: URL, socket?: string) => {
    const address = clientAddress(request, open.clientIpHeader, socket)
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
      // Link previews need the card image's full address, which only the running server knows;
      // each script and style is named with its content's hash, so a cache in front of the
      // server never hands a page a file from an earlier deploy.
      if (file === 'index.html')
        return new Response(await page(origin), {
          headers: {
            'content-type': TYPES.html as string,
            'cache-control': 'no-cache',
            ...UNFRAMED,
          },
        })
      return new Response(
        Bun.file(new URL(`./public/${file}`, import.meta.url)),
        {
          headers: {
            'content-type': TYPES[file.split('.').pop() ?? ''] ?? 'text/plain',
            'cache-control': 'no-cache',
          },
        },
      )
    }
    if (collection === 'config')
      return answer({
        agent: builder.agent,
        turnstile: open.turnstile?.siteKey,
        visitorKeys: open.visitorKeys,
        push: open.push,
        lifetimeMinutes: open.lifetimeMinutes,
        live: builder.live().length,
        maxProjects: open.maxProjects,
        units: open.units,
        egress: open.egress,
      })
    if (collection !== 'projects') return answer({}, StatusCodes.NOT_FOUND)
    const post = request.method === 'POST'
    if (!id) {
      if (!post) {
        const owner = url.searchParams.get('owner')
        // Open to anyone, a visitor sees their own apps alone.
        if (open.turnstile && !owner) return answer([])
        return answer(
          builder.store.all().filter((p) => !owner || p.owner === owner),
        )
      }
      const { owner, name, turnstile } = await body(request)
      if (typeof owner !== 'string' || !owner.trim())
        return answer(
          { error: { message: 'Say who you are' } },
          StatusCodes.BAD_REQUEST,
        )
      const admitted = await admit(address, turnstile)
      if ('refused' in admitted) return admitted.refused
      const made = await timed(() =>
        builder.create(
          owner.trim(),
          String(name || 'Untitled app').slice(0, 80),
          admitted.place,
        ),
      )
      return answer({ ...made.value, ms: made.ms }, StatusCodes.CREATED)
    }
    const project = builder.get(id)
    if (!verb) return answer({ ...project, status: await status(hb, project) })
    if (verb === 'events')
      return events(builder, id, url.searchParams.has('logs'), request)
    if (verb === 'turns' && post) {
      const { prompt, key } = await body(request)
      if (typeof prompt !== 'string' || !prompt.trim())
        return answer(
          { error: { message: 'Say what to build' } },
          StatusCodes.BAD_REQUEST,
        )
      const pasted = typeof key === 'string' ? key.trim() : ''
      const visitor =
        open.visitorKeys && pasted ? visitorAgent(pasted) : undefined
      if (pasted && !visitor)
        return answer(
          {
            error: {
              message: open.visitorKeys
                ? 'That key is neither an Anthropic nor an OpenAI key'
                : 'This builder uses its own agent',
            },
          },
          StatusCodes.BAD_REQUEST,
        )
      if (builder.building(id))
        return answer(
          { error: { message: 'This app is already building' } },
          StatusCodes.CONFLICT,
        )
      // The page follows the turn on its event stream; a failure is one of its events.
      builder
        .turn(id, prompt.trim().slice(0, 4000), visitor)
        .catch(() => undefined)
      return answer({ started: true }, StatusCodes.ACCEPTED)
    }
    const { version, remote, turnstile } = post ? await body(request) : {}
    if (verb === 'restore' && post) {
      const restored = await timed(() => builder.restore(id, Number(version)))
      return answer({ ...restored.value, ms: restored.ms })
    }
    if (verb === 'fork' && post) {
      const admitted = await admit(address, turnstile)
      if ('refused' in admitted) return admitted.refused
      const forked = await timed(() =>
        builder.fork(id, Number(version), admitted.place),
      )
      return answer({ ...forked.value, ms: forked.ms }, StatusCodes.CREATED)
    }
    if (verb === 'sleep' && post) {
      const slept = await timed(() => builder.sleep(id))
      return answer({ state: slept.value, ms: slept.ms })
    }
    if (verb === 'wake' && post) {
      const woke = await timed(() => builder.awake(project))
      return answer({ ...builder.get(id), ms: woke.ms })
    }
    if (verb === 'database')
      return answer(await database(await builder.awake(project)))
    if (verb === 'reach')
      return answer(await reachability(await builder.awake(project)))
    if (verb === 'export' && post) {
      const refused =
        typeof remote === 'string' && remote
          ? open.push
            ? remoteRefusal(remote)
            : 'This builder exports a bundle to download; it pushes nowhere'
          : undefined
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
    fetch: (request, server) =>
      route(
        request,
        new URL(request.url),
        server.requestIP(request)?.address,
      ).catch(failure),
  })
  origin = place.publicUrl?.href ?? server.url.href
  return {
    builder,
    url: origin,
    stop: () => {
      clearInterval(sweeping)
      return server.stop(true)
    },
  }
}

if (import.meta.main) {
  const { url, builder } = startAppBuilder()
  console.log(`The app builder is at ${url} (agent: ${builder.agent})`)
}
