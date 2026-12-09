// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One URL's view of the Hermitbox host: the `fetch` the SDK client under Hermitbox's MCP server
 * is given. Every request the server's tools make passes here, and only what this URL may do goes
 * on to the host's public API: its own sandboxes and snapshots, made as the demo makes them
 * (`make`, no internet, one unit, its labels and timers), within the URL's count and the host's
 * awake cap. Anything else gets the API's own error shape with a sentence that says what this
 * demo allows, so the agent reads it as any other refusal.
 *
 * It owns no state: the visitor's object (`visitor.ts`) holds the ids and is told through
 * `ScopeHooks` what was made, deleted, snapshotted and woken. Not for the MCP protocol or the
 * page: Hermitbox's MCP server and `visitor.ts` do those.
 */
import { StatusCodes } from 'http-status-codes'

/** What this URL holds: its sandboxes' ids and their snapshots' ids. */
export type Owned = { sandboxes: string[]; snapshots: string[] }

/** The make request every sandbox of this demo is made with, the fields the agent can't change. */
export type MakeFields = {
  image: string
  network: 'none'
  units: number
  ttl: number
  idle: number
  labels: Record<string, string>
}

export interface ScopeHooks {
  /** Before a sandbox is made or woken: null admits it, a sentence refuses it. */
  admit(kind: 'make' | 'wake', sandbox?: string): Promise<string | null>
  made(sandbox: string, ms: number): Promise<void>
  deleted(sandbox: string): Promise<void>
  snapshotted(sandbox: string, snapshot: string): Promise<void>
  /** A sleeping, stopped or resting sandbox answered a wake: how long it took, and how. */
  woke(sandbox: string, ms: number, tier: string | undefined): Promise<void>
}

export type ScopeOptions = {
  /** The public API's address, as the SDK client is given it. */
  api: string
  owned: () => Owned
  make: MakeFields
  /** The most sandboxes this URL holds at once. */
  sandboxes: number
  hooks: ScopeHooks
  send?: typeof fetch
}

/** A refusal in the API's own error shape, which the SDK turns into a `HermitboxError`. */
export function refusal(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status })
}

const notYours = () =>
  refusal(
    StatusCodes.NOT_FOUND,
    'not_found',
    'No sandbox with that id on this URL; sandbox_list gives yours',
  )

/** The verbs on one sandbox this URL may use, by method and the path after its id. */
const SANDBOX_ROUTES: [string, RegExp][] = [
  ['GET', /^$/],
  ['DELETE', /^$/],
  ['POST', /^\/token$/],
  ['POST', /^\/(wake|start|sleep|stop)$/],
  ['POST', /^\/snapshots$/],
  ['GET', /^\/snapshots$/],
  ['GET', /^\/(logs|endpoints|metrics|why)$/],
  ['POST', /^\/exec$/],
  ['GET', /^\/(files|file-chunks|data)\/.*/],
  ['PUT', /^\/(files|file-chunks|data)\/.*/],
]

/** The `fetch` for one URL's SDK client: see the file's comment. */
export function scopedFetch(options: ScopeOptions): typeof fetch {
  const send = options.send ?? fetch
  const api = new URL(options.api)
  const base = api.pathname.replace(/\/$/, '')
  /** Sandbox tokens this client was given, so an agent request carries only those. */
  const tokens = new Set<string>()

  async function makeSandbox(request: Request, url: URL) {
    const owned = options.owned()
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (!body || typeof body !== 'object')
      return refusal(
        StatusCodes.BAD_REQUEST,
        'invalid',
        'A JSON body is needed',
      )
    const fromPath = /\/v1\/snapshots\/([^/]+)\/sandboxes$/.exec(url.pathname)
    const snapshot =
      (fromPath ? decodeURIComponent(fromPath[1] as string) : undefined) ??
      (typeof body.snapshot === 'string' ? body.snapshot : undefined)
    if (snapshot !== undefined && !owned.snapshots.includes(snapshot))
      return refusal(
        StatusCodes.NOT_FOUND,
        'not_found',
        'No snapshot with that id on this URL; take one with sandbox_snapshot',
      )
    if (body.template !== undefined)
      return refusal(
        StatusCodes.FORBIDDEN,
        'not_allowed',
        `This demo makes one kind of sandbox: ${options.make.image}, without templates`,
      )
    if (
      snapshot === undefined &&
      body.image !== undefined &&
      body.image !== options.make.image
    )
      return refusal(
        StatusCodes.FORBIDDEN,
        'not_allowed',
        `This demo makes one kind of sandbox: ${options.make.image}`,
      )
    if (body.network !== undefined && body.network !== 'none')
      return refusal(
        StatusCodes.FORBIDDEN,
        'not_allowed',
        'A sandbox here has no internet',
      )
    if (typeof body.units === 'number' && body.units > options.make.units)
      return refusal(
        StatusCodes.FORBIDDEN,
        'not_allowed',
        `A sandbox here has ${options.make.units} unit`,
      )
    if (owned.sandboxes.length >= options.sandboxes)
      return refusal(
        StatusCodes.CONFLICT,
        'limit',
        `This URL holds ${options.sandboxes} sandboxes at once; delete one first`,
      )
    const refused = await options.hooks.admit('make')
    if (refused)
      return refusal(StatusCodes.SERVICE_UNAVAILABLE, 'busy', refused)
    const { image, ...fields } = options.make
    const made = {
      ...fields,
      ...(snapshot === undefined
        ? { image, entrypoint: body.entrypoint }
        : { snapshot }),
    }
    const headers = new Headers(request.headers)
    headers.delete('content-length')
    const started = Date.now()
    const answer = await send(new URL(`${base}/v1/sandboxes`, api), {
      method: 'POST',
      headers,
      body: JSON.stringify(made),
    })
    if (answer.ok) {
      const view = (await answer.clone().json()) as { id?: string }
      if (view.id) await options.hooks.made(view.id, Date.now() - started)
    }
    return answer
  }

  async function onSandbox(request: Request, id: string, rest: string) {
    if (!options.owned().sandboxes.includes(id)) return notYours()
    if (
      !SANDBOX_ROUTES.some(
        ([method, path]) => method === request.method && path.test(rest),
      )
    )
      return refusal(
        StatusCodes.FORBIDDEN,
        'not_allowed',
        'This demo keeps its sandboxes off the internet and their timers as they are',
      )
    const waking = rest === '/wake' || rest === '/start'
    if (waking) {
      const refused = await options.hooks.admit('wake', id)
      if (refused)
        return refusal(StatusCodes.SERVICE_UNAVAILABLE, 'busy', refused)
    }
    const started = Date.now()
    const answer = await send(request)
    if (!answer.ok) return answer
    if (waking) {
      const { tier } = (await answer.clone().json()) as { tier?: string }
      await options.hooks.woke(id, Date.now() - started, tier)
    } else if (rest === '/token') {
      const { token } = (await answer.clone().json()) as { token?: string }
      if (token) tokens.add(token)
    } else if (rest === '/snapshots' && request.method === 'POST') {
      const { id: snapshot } = (await answer.clone().json()) as {
        id?: string
      }
      if (snapshot) await options.hooks.snapshotted(id, snapshot)
    } else if (rest === '' && request.method === 'DELETE')
      await options.hooks.deleted(id)
    return answer
  }

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== api.origin || !url.pathname.startsWith(`${base}/`))
      return refusal(StatusCodes.FORBIDDEN, 'not_allowed', 'Not this host')
    const path = url.pathname.slice(base.length)
    // The sandbox's own agent: files, processes and ports, with a token only this client got.
    const agent = /^\/sandboxes\/([^/]+)(\/.*)?$/.exec(path)
    if (agent) {
      const bearer = request.headers
        .get('authorization')
        ?.replace(/^Bearer /, '')
      if (
        !options
          .owned()
          .sandboxes.includes(decodeURIComponent(agent[1] as string)) ||
        !bearer ||
        !tokens.has(bearer)
      )
        return notYours()
      return send(request)
    }
    if (path === '/v1/sandboxes' && request.method === 'GET') {
      const own = new URL(url)
      own.searchParams.set('labels', JSON.stringify(options.make.labels))
      return send(new Request(own, request))
    }
    if (
      request.method === 'POST' &&
      (path === '/v1/sandboxes' ||
        /^\/v1\/snapshots\/[^/]+\/sandboxes$/.test(path))
    )
      return makeSandbox(request, url)
    const one = /^\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(path)
    if (one)
      return onSandbox(
        request,
        decodeURIComponent(one[1] as string),
        one[2] ?? '',
      )
    if (path === '/v1/project')
      return refusal(
        StatusCodes.FORBIDDEN,
        'not_allowed',
        `One project serves every visitor of this demo; this URL holds ${options.sandboxes} sandboxes at once`,
      )
    return refusal(
      StatusCodes.FORBIDDEN,
      'not_allowed',
      'This demo serves its sandboxes, their files, commands, ports and snapshots',
    )
  }) as typeof fetch
}
