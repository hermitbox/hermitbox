// SPDX-License-Identifier: Apache-2.0
/** Where the app builder listens and who may use it. On a machine of its own it listens on
 * loopback and asks for nothing. Hosted (`APP_BUILDER_PUBLIC_URL` set, as on Railway), it listens
 * on every address at the platform's port and asks every request for `APP_BUILDER_PASSWORD`, and it
 * refuses to start without one. Not for the API itself, which serve.ts answers. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { StatusCodes } from 'http-status-codes'

/** Shorter passwords are refused: a public address is tried by anyone who finds it. */
export const MIN_PASSWORD_LENGTH = 16
const LOCAL_PORT = 3210

export type Hosting = {
  hostname: string
  port: number
  /** The origin the page is served from, when the server's own address isn't it. */
  publicUrl?: URL
  password?: string
}

export function hosting(
  env: Record<string, string | undefined>,
  port?: number,
): Hosting {
  const given = env.APP_BUILDER_PUBLIC_URL?.trim()
  if (!given)
    return {
      hostname: '127.0.0.1',
      port: port ?? Number(env.APP_BUILDER_PORT ?? LOCAL_PORT),
    }
  const publicUrl = new URL(given)
  const password = env.APP_BUILDER_PASSWORD ?? ''
  if (password.length < MIN_PASSWORD_LENGTH)
    throw new Error(
      `APP_BUILDER_PUBLIC_URL puts the app builder on a public address; set APP_BUILDER_PASSWORD to at least ${MIN_PASSWORD_LENGTH} characters`,
    )
  return {
    hostname: '0.0.0.0',
    port: port ?? Number(env.APP_BUILDER_PORT ?? env.PORT ?? LOCAL_PORT),
    publicUrl,
    password,
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

/** Nothing when the request may go on; otherwise the answer that asks the browser to sign in. */
export function refuseUnsigned(request: Request, password?: string) {
  if (password === undefined) return undefined
  const header = request.headers.get('authorization') ?? ''
  const [scheme, encoded] = header.split(' ')
  let given = ''
  if (scheme?.toLowerCase() === 'basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    given = decoded.slice(decoded.indexOf(':') + 1)
  }
  if (timingSafeEqual(digest(given), digest(password))) return undefined
  return new Response(null, {
    status: StatusCodes.UNAUTHORIZED,
    headers: {
      'www-authenticate': 'Basic realm="The app builder", charset="UTF-8"',
    },
  })
}
