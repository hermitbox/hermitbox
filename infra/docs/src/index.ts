// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The documentation at docs.hermitbox.dev: serves every release's built site (`site/`, gathered by
 * infra/docs/releases.sh), each under `/v<version>/`, and `main`'s latest docs under `/nightly/`.
 * The release this Worker names as default (`DEFAULT_VERSION`, falling back to `HERMITBOX_VERSION`)
 * is the newest stable release: `/latest/…` and an address without a version go to the same page of
 * it, and `/llms.txt` and `/llms-full.txt` answer with its files, so people and agents have one
 * stable address. Every host but docs.hermitbox.dev (the workers.dev preview), plus `/nightly/…`, is
 * kept out of search engines. Files whose address changes with their content (Astro's hashed
 * `_astro/` files, and the design system's under `design-system/`, linked with their digest or
 * renamed when they change) are kept for a year; pages, their Markdown twins and the agent files
 * are checked again on every visit.
 *
 * Not for building the pages (site/tools/build.ts) or for the installer (infra/get/).
 */
import { StatusCodes } from 'http-status-codes'
import { HERMITBOX_VERSION } from '../../../control/src/generated/release.ts'

export const PRODUCTION_HOST = 'docs.hermitbox.dev'
export const CURRENT = `/v${HERMITBOX_VERSION}/`
export const LATEST = '/latest'
export const NIGHTLY = '/nightly'
const VERSIONED = /^\/v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\/|$)/
const NIGHTLY_PATH = /^\/nightly(?:\/|$)/
const AGENT_FILES = new Set(['/llms.txt', '/llms-full.txt'])
const IMMUTABLE = /^\/(?:v[^/]+|nightly)\/(?:_astro|design-system)\//
export const KEEP = 'public, max-age=31536000, immutable'
export const REVALIDATE = 'public, max-age=0, must-revalidate'

type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> }
  DEFAULT_VERSION?: string
}

const currentPrefix = (env: Env) =>
  env.DEFAULT_VERSION && /^\d+\.\d+\.\d+$/.test(env.DEFAULT_VERSION)
    ? `/v${env.DEFAULT_VERSION}/`
    : CURRENT

const headersFor = (url: URL, answer: Response) => {
  const headers = new Headers(answer.headers)
  headers.set('strict-transport-security', 'max-age=31536000')
  headers.set('x-content-type-options', 'nosniff')
  headers.set('referrer-policy', 'strict-origin-when-cross-origin')
  headers.set('x-frame-options', 'DENY')
  if (url.pathname.endsWith('.md'))
    headers.set('content-type', 'text/markdown; charset=utf-8')
  if (url.pathname.endsWith('.txt'))
    headers.set('content-type', 'text/plain; charset=utf-8')
  headers.set(
    'cache-control',
    answer.status === StatusCodes.OK && IMMUTABLE.test(url.pathname)
      ? KEEP
      : REVALIDATE,
  )
  if (url.hostname !== PRODUCTION_HOST || NIGHTLY_PATH.test(url.pathname))
    headers.set('x-robots-tag', 'noindex, nofollow')
  return headers
}

async function asset(
  env: Env,
  request: Request,
  url: URL,
  path: string,
  current: string,
): Promise<Response> {
  const answer = await env.ASSETS.fetch(
    new Request(new URL(path, url), request),
  )
  if (answer.status !== StatusCodes.NOT_FOUND) return answer
  const missing = await env.ASSETS.fetch(
    new Request(new URL(`${current}404`, url), request),
  )
  return new Response(missing.body, {
    status: StatusCodes.NOT_FOUND,
    headers: missing.headers,
  })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const current = currentPrefix(env)
    let answer: Response
    if (AGENT_FILES.has(url.pathname))
      answer = await asset(
        env,
        request,
        url,
        `${current}${url.pathname.slice(1)}`,
        current,
      )
    else if (VERSIONED.test(url.pathname))
      // A version's root without its slash (`/v0.2.0`) goes to its index, like every other directory.
      answer =
        url.pathname.endsWith('/') || url.pathname.split('/').length > 2
          ? await asset(env, request, url, url.pathname + url.search, current)
          : new Response(null, {
              status: StatusCodes.MOVED_TEMPORARILY,
              headers: { location: `${url.pathname}/${url.search}` },
            })
    else if (NIGHTLY_PATH.test(url.pathname))
      answer =
        url.pathname === NIGHTLY
          ? new Response(null, {
              status: StatusCodes.MOVED_TEMPORARILY,
              headers: { location: `${NIGHTLY}/${url.search}` },
            })
          : await asset(env, request, url, url.pathname + url.search, current)
    else {
      // `/latest/…` names the newest release on purpose; any other address names no version.
      const page =
        url.pathname === LATEST || url.pathname.startsWith(`${LATEST}/`)
          ? url.pathname.slice(LATEST.length + 1)
          : url.pathname.slice(1)
      answer = new Response(null, {
        status: StatusCodes.MOVED_TEMPORARILY,
        headers: { location: `${current}${page}${url.search}` },
      })
    }
    return new Response(answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: headersFor(url, answer),
    })
  },
}
