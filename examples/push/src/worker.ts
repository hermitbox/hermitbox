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
import { StatusCodes } from 'http-status-codes'
import type { Env } from './env.ts'
import { advertise, type Push, receive, upload } from './git.ts'
import { readLimits } from './limits.ts'
import { readPreviewHost, readRemotePath, suggestName } from './names.ts'
import { forward } from './proxy.ts'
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
