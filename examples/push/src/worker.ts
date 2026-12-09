// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The push demo's Worker. On its own host it serves the page, the confirm
 * page and its small API, and takes `git push` to `/<name>` (`git.ts`). On a
 * host under it, `<name>-v<n>.<host>` or `<name>.<host>`, it is the preview:
 * every request goes to that version's sandbox at the Hermitbox host's edge,
 * which wakes a sleeping one, and a visit gives it another day.
 *
 * It is not for building previews (`preview.ts`) or for the limits' counts
 * (`gate.ts`, `remote.ts`).
 */
import { HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_S } from '../../../control/src/durations.ts'
import { visitCopy } from './copies.ts'
import type { Env } from './env.ts'
import { advertise, type Push, receive, upload } from './git.ts'
import { type Limits, readLimits } from './limits.ts'
import {
  previewUrl,
  readPreviewHost,
  readRemotePath,
  suggestName,
} from './names.ts'
import {
  allowedHosts,
  COPY_LABEL,
  LIVE_STATES,
  PREVIEW_LABEL,
} from './preview.ts'
import { forward } from './proxy.ts'
import { client, type Remote, type Version } from './remote.ts'
import { isCheckKey, verifyTurnstile } from './turnstile.ts'

export { Gate } from './gate.ts'
export { Remote } from './remote.ts'

/** The most running copies `/api/copies` reads the memory of. */
const METERED = 20
const MB = 1024 * 1024

/** The header our own checks carry the check key in. */
const CHECK_HEADER = 'x-push-check'

const json = (body: unknown, status: number = StatusCodes.OK) =>
  Response.json(body, { status })

/** The page a preview address answers when it holds no preview, its links
 * pointing at the demo's own host. */
async function missing(env: Env, request: Request, base: string) {
  const url = new URL('/gone.html', request.url)
  url.host = base
  const page = await (await env.ASSETS.fetch(new Request(url))).text()
  return new Response(
    page.replaceAll('https://push.hermitbox.dev', `${url.protocol}//${base}`),
    {
      status: StatusCodes.NOT_FOUND,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
  )
}

/** What a remote's address answers in a browser, which isn't Git. */
function remoteHint(remote: string) {
  return new Response(
    [
      'This address is a Git remote. Push a repository to it:',
      '',
      `  git push ${remote} main`,
      '',
      `The push prints a link to your app, running. ${new URL(remote).origin} has the rest.`,
      '',
    ].join('\n'),
    { headers: { 'content-type': 'text/plain; charset=utf-8' } },
  )
}

/** Starts a stopped preview if fewer than `limits.live` previews run,
 * holding its place at the gate while it starts: `started`, `full` when
 * every place is taken, or `gone` when its sandbox no longer exists. */
async function startPreview(
  env: Env,
  ctx: ExecutionContext,
  remote: DurableObjectStub<Remote>,
  version: Version,
  limits: Limits,
) {
  const hb = client(env)
  const running = (await hb.sandboxes({ labels: PREVIEW_LABEL }))
    .filter((each) => LIVE_STATES.has(each.state))
    .map((each) => each.id)
  const gate = env.GATE.get(env.GATE.idFromName('gate'))
  const token = await gate.placePreview(running, limits)
  if (!token) return 'full' as const
  let started = false
  let gone = false
  // Held by its id before it starts, so the gate never counts it twice.
  await gate.placed(token, version.sandbox)
  try {
    await (await hb.sandbox(version.sandbox, { wake: false })).start()
    await remote.previewStarted(version.n)
    started = true
  } catch (error) {
    // Left stopped, or deleted (its lifetime ended); the place is freed.
    gone =
      error instanceof HermitboxError && error.status === StatusCodes.NOT_FOUND
  }
  // Its place is held until Hermitbox lists it running.
  ctx.waitUntil(
    gate
      .placed(token, started ? version.sandbox : undefined)
      .catch(() => undefined),
  )
  return started
    ? ('started' as const)
    : gone
      ? ('gone' as const)
      : ('full' as const)
}

/** What a stopped preview answers while every place is taken. */
function stoppedPage(live: number) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stopped for now</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:3em auto;padding:0 16px">
<h1 style="font-size:1.3em">This preview is stopped for now</h1>
<p>It stopped after a few minutes without a visit. Its files are kept, but all ${live} previews this demo runs at once are in use right now. Try again in a few minutes.</p>`,
    {
      status: StatusCodes.SERVICE_UNAVAILABLE,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(MINUTE_S),
      },
    },
  )
}

/** The shared preview of a version: every visitor sees the same sandbox. */
async function sharedPreview(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  base: string,
  target: { name: string; version: number },
) {
  const limits = readLimits(env)
  const remote = env.REMOTE.get(env.REMOTE.idFromName(target.name))
  const visit = await remote.visit(target.version, limits)
  if (!visit?.version) return missing(env, request, base)
  const { version, extendS } = visit
  // A preview the alarm stopped starts again when a place is free.
  if (version.stopped) {
    const start = await startPreview(env, ctx, remote, version, limits)
    if (start === 'gone') return missing(env, request, base)
    if (start === 'full') return stoppedPage(limits.live)
  }
  if (extendS)
    ctx.waitUntil(
      client(env)
        .sandbox(version.sandbox, { wake: false })
        .then((box) => box.setTtl(extendS))
        .catch(() => undefined),
    )
  const answer = await forward(
    request,
    env,
    ctx,
    version.origin,
    version.sandbox,
  )
  if (!answer) return missing(env, request, base)
  // A WebSocket (a dev server's reload channel) is handed over as it is.
  if (answer.webSocket) return answer
  const reply = new Response(answer.body, answer)
  reply.headers.set('x-hermitbox-preview', `${target.name} v${version.n}`)
  return reply
}

/** A preview host: the visitor's own copy where they have or can get one
 * (`copies.ts`), the shared preview otherwise. */
async function preview(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  base: string,
  target: { name: string; version: number },
  address: string,
) {
  const url = new URL(request.url)
  return visitCopy(
    {
      request,
      env,
      ctx,
      limits: readLimits(env),
      name: target.name,
      wanted: target.version,
      allowed: allowedHosts(env),
      newest: previewUrl(url.protocol, base, target.name),
      address,
      checked: await isCheckKey(
        env.PUSH_CHECK_KEY,
        request.headers.get(CHECK_HEADER),
      ),
    },
    () => sharedPreview(request, env, ctx, base, target),
  )
}

/** How many visitors' copies there are, and the memory each running one
 * uses, read from Hermitbox: what the demo's numbers are measured from. */
async function copiesNow(env: Env) {
  const hb = client(env)
  const copies = await hb.sandboxes({ labels: COPY_LABEL })
  const live = copies.filter((each) => each.state === 'running')
  const memoryMb = await Promise.all(
    live.slice(0, METERED).map(async (each) => {
      const sample = await each.metrics().catch(() => undefined)
      const bytes = sample?.metrics?.memoryWorkingSetBytes
      return typeof bytes === 'number' ? Math.round(bytes / MB) : null
    }),
  )
  return json({
    running: live.length,
    made: copies.length,
    cap: readLimits(env).copies,
    memoryMb,
  })
}

async function confirm(request: Request, env: Env, address: string) {
  const body = (await request.json().catch(() => ({}))) as {
    name?: string
    code?: string
    token?: string
  }
  if (!body.name || !body.code)
    return json({ error: 'name and code' }, StatusCodes.BAD_REQUEST)
  const checked = await isCheckKey(
    env.PUSH_CHECK_KEY,
    request.headers.get(CHECK_HEADER),
  )
  if (
    !checked &&
    !(await verifyTurnstile(env.TURNSTILE_SECRET, body.token, address))
  )
    return json(
      { error: 'The person check failed; try again.' },
      StatusCodes.FORBIDDEN,
    )
  const remote = env.REMOTE.get(env.REMOTE.idFromName(body.name))
  const ok = await remote.confirm(body.code, readLimits(env))
  return ok
    ? json({ ok: true })
    : json(
        { error: 'This link was used or has ended. Push again for a new one.' },
        StatusCodes.NOT_FOUND,
      )
}

/** No other page may frame the demo's own host's pages, so none can lay a
 * decoy over the confirm page's button. A preview host's pages may be framed
 * by that host alone (`copies.ts`). */
export function unframed(response: Response) {
  const answered = new Response(response.body, response)
  answered.headers.set('content-security-policy', "frame-ancestors 'none'")
  answered.headers.set('x-frame-options', 'DENY')
  return answered
}

/** The demo's own host: its page, the confirm page and its small API, and
 * `git push` to `/<name>`. */
async function home(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  base: string,
  address: string,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/api/name') return json({ name: suggestName() })
  if (url.pathname === '/api/copies') return copiesNow(env)
  if (url.pathname === '/api/config')
    return json({ siteKey: env.TURNSTILE_SITE_KEY })
  if (url.pathname === '/api/confirm' && request.method === 'POST')
    return confirm(request, env, address)
  if (url.pathname.startsWith('/confirm/'))
    return env.ASSETS.fetch(new Request(new URL('/confirm.html', url)))

  const path = readRemotePath(url.pathname)
  if (path && (path.rest === '/info/refs' || path.rest.startsWith('/git-'))) {
    const push: Push = {
      name: path.name,
      env,
      limits: readLimits(env),
      address,
      protocol: url.protocol,
      base,
      checked: await isCheckKey(
        env.PUSH_CHECK_KEY,
        request.headers.get(CHECK_HEADER),
      ),
      ctx,
    }
    const service = url.searchParams.get('service')
    if (path.rest === '/info/refs' && service === 'git-receive-pack')
      return advertise(push)
    if (path.rest === '/git-receive-pack' && request.method === 'POST')
      return receive(push, request)
    if (
      (path.rest === '/info/refs' && service === 'git-upload-pack') ||
      (path.rest === '/git-upload-pack' && request.method === 'POST')
    )
      return upload(request)
    return new Response('Not a Git request.\n', {
      status: StatusCodes.BAD_REQUEST,
    })
  }
  const asset = await env.ASSETS.fetch(request)
  if (asset.status === StatusCodes.NOT_FOUND && path && path.rest === '')
    return remoteHint(`${url.origin}/${path.name}`)
  return asset
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)
    const base = env.PUSH_HOST ?? url.host
    if (base.replace(/:\d+$/, '').toLowerCase().endsWith('.workers.dev')) {
      return new Response(
        'Previews require a custom domain with wildcard routes and PUSH_HOST (or PUSH_HOST=localhost:8787 in .dev.vars for local dev); .workers.dev has no wildcard subdomains for per-preview origin isolation.\n',
        {
          status: StatusCodes.UNPROCESSABLE_ENTITY,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        },
      )
    }
    const address = request.headers.get('cf-connecting-ip') ?? 'local'
    const target = readPreviewHost(url.host, base)
    if (target) return preview(request, env, ctx, base, target, address)
    if (url.host !== base)
      return new Response(null, { status: StatusCodes.NOT_FOUND })
    return unframed(await home(request, env, ctx, base, address))
  },
} satisfies ExportedHandler<Env>
