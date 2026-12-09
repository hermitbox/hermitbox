/** The address a visitor types, read the way an address bar reads it. */
import { limits } from './limits.ts'

/** An address as typed, as the browser opens it: `example.com` is `https://example.com/`.
 * Only http and https; one with a user name or password is refused, so none reaches a log. */
export function address(typed: unknown): URL | null {
  const url = parsed(typed)
  if (!url || url.username || url.password) return null
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
}

/** Whether typed text, read as an address, carries a user name or a password: it is neither
 * opened nor searched for, so it never leaves the page. */
export function credentials(typed: unknown): boolean {
  const url = parsed(typed)
  return !!url && (url.username !== '' || url.password !== '')
}

function parsed(typed: unknown): URL | null {
  if (typeof typed !== 'string') return null
  const text = typed.trim()
  if (!text || /\s/.test(text) || text.length > limits.urlChars) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
    ? text
    : `https://${text}`
  return URL.canParse(withScheme) ? new URL(withScheme) : null
}
