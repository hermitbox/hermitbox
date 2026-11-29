// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The documentation at docs.hermitbox.dev: serves the built site (`site/`), whose pages live under
 * `/v<version>/`. An address without a version goes to the same page of the version this Worker
 * was built with, and `/llms.txt` and `/llms-full.txt` answer with that version's files, so agents
 * have one stable address. Every host but docs.hermitbox.dev (the workers.dev preview) is kept out
 * of search engines.
 *
 * Not for building the pages (site/tools/build.ts) or for the installer (infra/get/).
 */
import { StatusCodes } from 'http-status-codes'
import { HERMITBOX_VERSION } from '../../../control/src/generated/release.ts'
import { MOVED } from './moved.ts'

export const PRODUCTION_HOST = 'docs.hermitbox.dev'
export const CURRENT = `/v${HERMITBOX_VERSION}/`
const VERSIONED = /^\/v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\/|$)/
const AGENT_FILES = new Set(['/llms.txt', '/llms-full.txt'])

type Env = { ASSETS: { fetch(request: Request): Promise<Response> } }

const headersFor = (url: URL, answer: Response) => {
  const headers = new Headers(answer.headers)
  headers.set('strict-transport-security', 'max-age=31536000')
  headers.set('x-content-type-options', 'nosniff')
  headers.set('referrer-policy', 'strict-origin-when-cross-origin')
  headers.set('x-frame-options', 'DENY')
  if (url.pathname.endsWith('.md')) headers.set('content-type', 'text/markdown; charset=utf-8')
  if (url.pathname.endsWith('.txt')) headers.set('content-type', 'text/plain; charset=utf-8')
  if (url.hostname !== PRODUCTION_HOST) headers.set('x-robots-tag', 'noindex, nofollow')
  return headers
}

const MOVED_ROUTES = Object.keys(MOVED).sort((a, b) => b.length - a.length)

/** Where a moved page of the current version lives now (moved.ts), or undefined. The longest moved
 * route wins, so `connect/mcp/claude` is not read as a page below `connect`. */
export function movedTo(path: string): string | undefined {
  if (!path.startsWith(CURRENT)) return undefined
  const rest = path.slice(CURRENT.length)
  const route = MOVED_ROUTES.find((route) => rest.startsWith(`${route}/`) || rest.startsWith(`${route}.md`))
  return route === undefined ? undefined : `${CURRENT}${MOVED[route]}${rest.slice(route.length)}`
}

async function asset(env: Env, request: Request, url: URL, path: string): Promise<Response> {
  const answer = await env.ASSETS.fetch(new Request(new URL(path, url), request))
  if (answer.status !== StatusCodes.NOT_FOUND) return answer
  const moved = movedTo(url.pathname)
  if (moved)
    return new Response(null, {
      status: StatusCodes.MOVED_PERMANENTLY,
      headers: { location: `${moved}${url.search}` },
    })
  const missing = await env.ASSETS.fetch(new Request(new URL(`${CURRENT}404`, url), request))
  return new Response(missing.body, { status: StatusCodes.NOT_FOUND, headers: missing.headers })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    let answer: Response
    if (AGENT_FILES.has(url.pathname))
      answer = await asset(env, request, url, `${CURRENT}${url.pathname.slice(1)}`)
    else if (VERSIONED.test(url.pathname))
      // A version's root without its slash (`/v0.2.0`) goes to its index, like every other directory.
      answer =
        url.pathname.endsWith('/') || url.pathname.split('/').length > 2
          ? await asset(env, request, url, url.pathname + url.search)
          : new Response(null, {
              status: StatusCodes.MOVED_TEMPORARILY,
              headers: { location: `${url.pathname}/${url.search}` },
            })
    else
      answer = new Response(null, {
        status: StatusCodes.MOVED_TEMPORARILY,
        headers: { location: `${CURRENT}${url.pathname.slice(1)}${url.search}` },
      })
    return new Response(answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: headersFor(url, answer),
    })
  },
}
