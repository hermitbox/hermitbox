// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The installer at hbx.sh: `curl -fsSL https://hbx.sh | sh` runs the newest release's
 * install.sh, `/nightly` the newest nightly pre-release's, and `/v<version>` a pinned one. The
 * script is the release's own asset on GitHub, passed through byte for byte; this Worker adds
 * nothing to it and verifies nothing itself (the script verifies what it downloads). A browser is
 * sent to the project instead of a shell script.
 *
 * Not for release binaries, the documentation or anything a user serves.
 */
import { StatusCodes } from 'http-status-codes'
import { MINUTE_S } from '../../../control/src/durations.ts'
import {
  compareReleaseVersion,
  isNightlyVersion,
} from '../../../control/src/release-version.ts'

export const REPOSITORY = 'https://github.com/hermitbox/hermitbox'
/** How long the edge keeps an answer for the newest release: a new release reaches users this fast. */
const LATEST_CACHE_S = 5 * MINUTE_S
/** How long a missing release is remembered at the edge before GitHub is asked again. */
const MISSING_CACHE_S = MINUTE_S
/** A pinned version's script never changes. */
const PINNED_CACHE_S = 365 * 24 * 60 * MINUTE_S
const VERSION = /^\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/install\.sh)?\/?$/
const SCRIPT = 'text/x-shellscript; charset=utf-8'

/** A script that says why there is nothing to install, so `curl … | sh` fails with a reason. */
export function absent(what: string): string {
  return `#!/bin/sh\necho "hermitbox: ${what}. See ${REPOSITORY}" >&2\nexit 1\n`
}

function wantsPage(request: Request): boolean {
  const agent = request.headers.get('user-agent') ?? ''
  if (/^(curl|Wget|fetch|libfetch|HTTPie|PowerShell)\b/i.test(agent))
    return false
  return (request.headers.get('accept') ?? '').includes('text/html')
}

function moved(): Response {
  return new Response(null, {
    status: StatusCodes.MOVED_TEMPORARILY,
    headers: { location: REPOSITORY },
  })
}

/**
 * The release host failed. Answered as a script, not an HTTP error: `curl -f` drops an error's
 * body, so `sh` would run nothing and succeed. This way the install stops, with the reason.
 */
function failed(method: string): Response {
  return new Response(
    method === 'HEAD'
      ? null
      : absent('the release host answered an error; try again'),
    {
      headers: { 'content-type': SCRIPT, 'cache-control': 'no-store' },
    },
  )
}

async function script(
  asset: string,
  missing: string,
  cacheSeconds: number,
  method: string,
): Promise<Response> {
  // By status: a found script keeps its lifetime, a missing one is asked again within a minute (a
  // release published after someone asked must show), and an error is never kept.
  // `cf` is the Workers runtime's own fetch option, unknown to the DOM and Bun types.
  const init: RequestInit & { cf: Record<string, unknown> } = {
    redirect: 'follow',
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: {
        '200-299': cacheSeconds,
        '404': MISSING_CACHE_S,
        '400-599': 0,
      },
    },
  }
  let upstream: Response
  try {
    upstream = await fetch(asset, init)
  } catch {
    // No answer at all (a refused or reset connection) stops the install the same way an error does.
    return failed(method)
  }
  if (upstream.status === StatusCodes.NOT_FOUND) {
    return new Response(method === 'HEAD' ? null : absent(missing), {
      headers: {
        'content-type': SCRIPT,
        'cache-control': `public, max-age=${MISSING_CACHE_S}`,
      },
    })
  }
  if (!upstream.ok) return failed(method)
  return new Response(method === 'HEAD' ? null : upstream.body, {
    headers: {
      'content-type': SCRIPT,
      'cache-control': `public, max-age=${cacheSeconds}`,
    },
  })
}

async function nightlyScript(method: string): Promise<Response> {
  const init: RequestInit & { cf: Record<string, unknown> } = {
    redirect: 'follow',
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: {
        '200-299': LATEST_CACHE_S,
        '400-599': 0,
      },
    },
  }
  let feed: Response
  try {
    feed = await fetch(`${REPOSITORY}/releases.atom`, init)
  } catch {
    return failed(method)
  }
  if (!feed.ok) return failed(method)
  const atom = await feed.text()
  const candidates = new Set<string>()
  for (const match of atom.matchAll(/\/releases\/tag\/v([^"'<\s&]+)/g)) {
    const candidate = match[1]
    if (candidate && isNightlyVersion(candidate)) candidates.add(candidate)
  }
  const latest = [...candidates].sort((a, b) => compareReleaseVersion(b, a))[0]
  if (!latest) {
    return new Response(
      method === 'HEAD' ? null : absent('there is no nightly release yet'),
      {
        headers: {
          'content-type': SCRIPT,
          'cache-control': `public, max-age=${MISSING_CACHE_S}`,
        },
      },
    )
  }
  return script(
    `${REPOSITORY}/releases/download/v${latest}/install.sh`,
    `there is no release v${latest}`,
    LATEST_CACHE_S,
    method,
  )
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, {
        status: StatusCodes.METHOD_NOT_ALLOWED,
        headers: { allow: 'GET, HEAD' },
      })
    }
    const { pathname } = new URL(request.url)
    if (pathname === '/' || pathname === '/install.sh') {
      if (wantsPage(request)) return moved()
      return script(
        `${REPOSITORY}/releases/latest/download/install.sh`,
        'there is no release yet',
        LATEST_CACHE_S,
        request.method,
      )
    }
    if (pathname === '/nightly' || pathname === '/nightly/install.sh') {
      if (wantsPage(request)) return moved()
      return nightlyScript(request.method)
    }
    const pinned = VERSION.exec(pathname)
    if (pinned) {
      if (wantsPage(request)) return moved()
      const version = pinned[1]
      return script(
        `${REPOSITORY}/releases/download/v${version}/install.sh`,
        `there is no release v${version}`,
        PINNED_CACHE_S,
        request.method,
      )
    }
    return moved()
  },
}
