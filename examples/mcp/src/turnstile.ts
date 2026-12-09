// SPDX-License-Identifier: AGPL-3.0-only
/** Checks a Turnstile token with Cloudflare's siteverify endpoint before a URL is made, and the
 * check key our own live checks send instead. */

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

export async function verifyTurnstile(
  secret: string,
  token: string | undefined,
  address: string,
  send: typeof fetch = fetch,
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

/** Whether `given` is the check key, compared in constant time. */
export async function isCheckKey(
  key: string | undefined,
  given: string | null,
) {
  if (!key || !given) return false
  const digest = async (text: string) =>
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
    )
  const [a, b] = await Promise.all([digest(key), digest(given)])
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i]
  return difference === 0
}
