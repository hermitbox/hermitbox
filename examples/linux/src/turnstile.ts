// SPDX-License-Identifier: Apache-2.0
/** Checks a Turnstile token with Cloudflare's siteverify endpoint, before a visitor's first machine is made. */

import type { Fetch } from './hermitbox.ts'

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

export async function verifyTurnstile(
  secret: string,
  token: string | undefined,
  address: string,
  send: Fetch = (url, init) => fetch(url, init),
): Promise<boolean> {
  if (!secret || !token) return false
  const form = new FormData()
  form.append('secret', secret)
  form.append('response', token)
  if (address) form.append('remoteip', address)
  const response = await send(SITEVERIFY, { method: 'POST', body: form })
  if (!response.ok) return false
  const result = (await response.json()) as { success?: boolean }
  return result.success === true
}
