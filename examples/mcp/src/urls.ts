// SPDX-License-Identifier: AGPL-3.0-only
/** A URL's secret and the paths that carry it; not for what is served there (`worker.ts`). */

/** A URL's secret: 32 random bytes, base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/
const SECRET_BYTES = 32

export function newSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(SECRET_BYTES))
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

/** The secret in `/u/<secret>/mcp` or `/api/u/<secret>[/live]`, and which of them it is. */
export function route(pathname: string) {
  const match = /^\/(api\/)?u\/([^/]+)(\/mcp|\/live)?$/.exec(pathname)
  if (!match || !SECRET.test(match[2] as string)) return null
  const api = match[1] !== undefined
  const tail = match[3]
  if (!api && tail === '/mcp')
    return { secret: match[2] as string, kind: 'mcp' as const }
  if (api && tail === undefined)
    return { secret: match[2] as string, kind: 'view' as const }
  if (api && tail === '/live')
    return { secret: match[2] as string, kind: 'live' as const }
  return null
}
