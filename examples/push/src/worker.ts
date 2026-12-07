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
import { MINUTE_MS, SECOND_MS } from '../../../control/src/durations.ts'
import type { Env } from './env.ts'
import { advertise, type Push, receive, upload } from './git.ts'
import { readLimits } from './limits.ts'
import { readPreviewHost, readRemotePath, suggestName } from './names.ts'
import { client } from './remote.ts'
import { isCheckKey, verifyTurnstile } from './turnstile.ts'

export { Gate } from './gate.ts'
export { Remote } from './remote.ts'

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

/** Hop-by-hop and Cloudflare's own headers stay here; the rest go on. */
const DROPPED = [
  'host',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'x-forwarded-proto',
  'x-real-ip',
]

/**
 * Cloudflare's own answers for an origin that reset the connection, refused
 * it or never answered: 520 to 524 in Cloudflare's "Cloudflare 5xx errors"
 * (developers.cloudflare.com/support/troubleshooting/http-status-codes/).
 * A Worker's fetch passes them on when the host's edge resets a request to a
 * preview that is still waking.
 */
const CLOUDFLARE_ORIGIN_ERRORS = [520, 521, 522, 523, 524]

/** The answers a waking preview gives until its app listens again. */
const WAKING = new Set<number>([
  StatusCodes.BAD_GATEWAY,
  StatusCodes.SERVICE_UNAVAILABLE,
  StatusCodes.GATEWAY_TIMEOUT,
  ...CLOUDFLARE_ORIGIN_ERRORS,
])
/** How long a request waits for a waking preview, and how often it asks. */
const WAKE_MS = MINUTE_MS
const WAKE_POLL_MS = SECOND_MS / 2

/**
 * Whether Hermitbox says a version's sandbox no longer exists. At the edge a
 * deleted sandbox and a waking one answer alike (503), so a request asks
 * once before it waits.
 */
async function gone(env: Env, version: { sandbox: string }) {
  try {
    await client(env).sandbox(version.sandbox, { wake: false })
    return false
  } catch (error) {
    return (
      error instanceof HermitboxError && error.status === StatusCodes.NOT_FOUND
    )
  }
}

async function preview(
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
  if (extendS)
    ctx.waitUntil(
      client(env)
        .sandbox(version.sandbox, { wake: false })
        .then((box) => box.setTtl(extendS))
        .catch(() => undefined),
    )
  const url = new URL(request.url)
  const upstream = new URL(url.pathname + url.search, version.origin)
  const headers = new Headers(request.headers)
  for (const name of DROPPED) headers.delete(name)
  const send = () =>
    fetch(upstream, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
    })
  let answer = await send()
  // A preview that was asleep wakes on this request, and its app takes a
  // few seconds to listen again: a request that can be sent twice waits for
  // it here, so the visitor sees the page and never the gap.
  const repeatable =
    (request.method === 'GET' || request.method === 'HEAD') &&
    !request.headers.get('upgrade')
  // Whether the sandbox is gone is asked beside the first wait, so a wake
  // isn't held up by the question.
  let deleted = false
  if (repeatable && WAKING.has(answer.status))
    ctx.waitUntil(
      gone(env, version).then((isGone) => {
        deleted = isGone
      }),
    )
  const until = Date.now() + WAKE_MS
  while (repeatable && WAKING.has(answer.status) && Date.now() < until) {
    await answer.body?.cancel()
    await scheduler.wait(WAKE_POLL_MS)
    if (deleted) return missing(env, request, base)
    answer = await send()
  }
  // A WebSocket (a dev server's reload channel) is handed over as it is.
  if (answer.webSocket) return answer
  const reply = new Response(answer.body, answer)
  reply.headers.set('x-hermitbox-preview', `${target.name} v${version.n}`)
  return reply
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

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)
    const base = env.PUSH_HOST ?? url.host
    const address = request.headers.get('cf-connecting-ip') ?? 'local'
    const target = readPreviewHost(url.host, base)
    if (target) return preview(request, env, ctx, base, target)
    if (url.host !== base)
      return new Response(null, { status: StatusCodes.NOT_FOUND })

    if (url.pathname === '/api/name') return json({ name: suggestName() })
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
  },
} satisfies ExportedHandler<Env>
