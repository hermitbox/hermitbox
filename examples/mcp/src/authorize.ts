/**
 * The page an MCP client sends a person to when it first connects: it says
 * which client is asking and where the tokens go, takes a Turnstile check,
 * and on approval makes the sign-in's first machine and completes the OAuth
 * grant with it.
 *
 * Consent uses the OAuth library's handles (bound to the browser, used
 * once); everything the client said about itself is escaped. Not for the
 * OAuth protocol itself, which the library serves.
 */
import { AuthorizationError } from '@cloudflare/workers-oauth-provider'
import type { Env } from './env.ts'
import { bounds, limits } from './limits.ts'
import { random } from './machine.ts'

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

function html(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] ?? c,
  )
}

function page(body: string, headers = new Headers(), status = 200): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>hermitbox · mcp · sign in</title>
<link rel="stylesheet" href="/console.css">
<style>
  .screen { overflow-y: auto; padding: 16px; max-width: 72ch; }
  .hi { color: var(--hi); } .ok { color: var(--ok); } .warn { color: var(--warn); } .err { color: var(--err); } .dim { color: var(--dim); }
  button { all: unset; cursor: pointer; padding: 2px 12px; border: 1px solid var(--line); color: var(--hi); margin-right: 8px; }
  button[disabled] { color: var(--dim); cursor: default; }
  button.go:not([disabled]) { border-color: var(--ok); color: var(--ok); }
  p { margin: 0 0 1em; }
</style></head>
<body><main class="screen">${body}</main>
<footer class="status"><span class="mark">hermitbox</span><span class="seg">mcp</span><span class="fill">sign in</span></footer>
</body></html>`,
    { status, headers },
  )
}

export async function verifyTurnstile(
  env: Env,
  token: string,
  address: string,
): Promise<boolean> {
  const form = new FormData()
  form.append('secret', env.TURNSTILE_SECRET)
  form.append('response', token)
  form.append('remoteip', address)
  const answer = await fetch(SITEVERIFY, { method: 'POST', body: form })
  const outcome = (await answer.json()) as { success?: boolean }
  return outcome.success === true
}

/** GET /authorize: what is asking, and the button that makes a machine for it. */
export async function askConsent(
  request: Request,
  env: Env,
): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER
  const authRequest = await oauth.parseAuthRequest(request)
  const what = await oauth.describeConsent(authRequest)
  const { handle, headers } = await oauth.beginConsent(authRequest)
  const name = html(what.clientName)
  const domain = what.clientDomain
    ? ` <span class="dim">(${html(what.clientDomain)})</span>`
    : ''
  const loopback = what.redirectIsLoopback
    ? '<p class="warn">It sends the sign-in to a program on your own computer; any program there could be listening, whatever name the client gave.</p>'
    : ''
  return page(
    `<p class="hi">Hermitbox: a Linux machine for your agent.</p>
<p><span class="hi">${name}</span>${domain} asks to use one. The sign-in goes back to <span class="hi">${html(what.redirectHost)}</span>.</p>
${loopback}
<p>Approving makes a Linux machine in one Cloudflare Durable Object: ${limits.memoryMiB} MiB of memory, ${limits.diskBytes / 1048576} MiB of disk, no network. The client can run commands, read and write files, snapshot, rewind and fork it. It sleeps when unused and is deleted, with everything on it, ${limits.lifetimeMs / 3_600_000} hours after the client last uses it, and ${bounds(env).maxAgeDays} days after you approve at the latest.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${html(handle)}">
<div class="cf-turnstile" data-sitekey="${html(env.TURNSTILE_SITE_KEY)}" data-appearance="interaction-only" data-callback="ready"></div>
<p><button class="go" name="decision" value="approve" id="go" disabled>approve</button><button name="decision" value="deny">deny</button></p>
<p class="dim" id="wait">Checking that you are a person…</p>
</form>
<script>function ready(){document.getElementById('go').disabled=false;document.getElementById('wait').textContent=''}</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`,
    headers,
  )
}

/** POST /authorize: the person's answer. */
export async function answerConsent(
  request: Request,
  env: Env,
): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER
  const form = await request.clone().formData()
  const handle = String(form.get('handle') ?? '')
  try {
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(request, handle)
      denied.headers.set('Location', denied.redirectTo)
      return new Response(null, { status: 302, headers: denied.headers })
    }
    const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    const token = String(form.get('cf-turnstile-response') ?? '')
    if (!token || !(await verifyTurnstile(env, token, address)))
      return page(
        '<p class="err">The check that you are a person failed. Go back to your client and connect again.</p>',
        new Headers(),
        403,
      )
    const approved = await oauth.approveConsent(request, handle)
    const owner = random(16)
    const machine = random(16)
    const now = Date.now()
    const gate = env.GATE.get(env.GATE.idFromName('gate'))
    const admission = await gate.signIn(machine, owner, address, now)
    if (!admission.ok)
      return page(
        `<p class="err">${html(admission.reason)}</p>`,
        approved.headers,
        429,
      )
    await env.MACHINE.get(env.MACHINE.idFromName(machine)).create({
      id: machine,
      name: `mcp-${machine.slice(0, 4)}`,
      owner,
      expiresAt: admission.until,
    })
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: owner,
      metadata: {},
      scope: approved.request.scope,
      props: { owner, machine },
    })
    approved.headers.set('Location', redirectTo)
    return new Response(null, { status: 302, headers: approved.headers })
  } catch (error) {
    if (error instanceof AuthorizationError)
      return page(
        `<p class="err">${html(error.message)}. Go back to your client and connect again.</p>`,
        new Headers(),
        400,
      )
    throw error
  }
}
