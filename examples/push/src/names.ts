// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The names a visitor meets: a remote's name in the push URL
 * (`https://push.hermitbox.dev/<name>`), and the preview addresses made from
 * it, `<name>-v<n>.<base>` for one version and `<name>.<base>` for the
 * newest. A name ends in no `-v<digits>`, so an address reads one way.
 *
 * It is not for what a remote holds: `remote.ts` keeps that.
 */

/** Lower-case letters, digits and single hyphens, 3 to 40 long, so
 * `<name>-v<n>` stays inside a DNS label's 63 characters (RFC 1035). */
const NAME = /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,38}[a-z0-9]$/
const VERSIONED = /-v\d+$/

/** The remote's name from a push URL's path, `/<name>` or `/<name>.git`,
 * with what follows it (`/info/refs`, `/git-receive-pack`). */
export function readRemotePath(pathname: string) {
  const match = /^\/([^/]+?)(?:\.git)?(\/.*)?$/.exec(pathname)
  if (!match) return
  const name = match[1].toLowerCase()
  if (!isName(name)) return
  return { name, rest: match[2] ?? '' }
}

export function isName(name: string) {
  return NAME.test(name) && !VERSIONED.test(name)
}

export const PREVIEW_PREFIX = '/_preview/'

function parsePreviewLabel(label: string) {
  const versioned = /^(.+)-v(\d+)$/.exec(label)
  const name = versioned ? (versioned[1] ?? '') : label
  if (!isName(name)) return
  return { name, version: versioned ? Number(versioned[2]) : 0 }
}

/** Whether previews on `base` must share its origin path (`.workers.dev`
 * does not support wildcard subdomains). */
export function usesPathPreviews(base: string) {
  return base.toLowerCase().endsWith('.workers.dev')
}

/** Which remote and version a preview address names under `base`, or
 * nothing when it isn't one. Version 0 means the newest. */
export function readPreviewHost(host: string, base: string) {
  const suffix = `.${base}`
  if (!host.endsWith(suffix)) return
  const label = host.slice(0, -suffix.length)
  if (label.includes('.')) return
  return parsePreviewLabel(label)
}

/** Which remote and version a `/_preview/<label>/...` path names. */
export function readPreviewPath(pathname: string) {
  const match = /^\/_preview\/([^/]+)(\/.*)?$/.exec(pathname)
  if (!match) return
  const label = match[1] ?? ''
  const parsed = parsePreviewLabel(label)
  if (!parsed) return
  return {
    ...parsed,
    prefix: `${PREVIEW_PREFIX}${label}`,
    rest: match[2] ?? '',
  }
}

/** The address of `name`'s version `n` (or its newest, for 0). */
export function previewUrl(
  protocol: string,
  base: string,
  name: string,
  n = 0,
) {
  const label = n ? `${name}-v${n}` : name
  return usesPathPreviews(base)
    ? `${protocol}//${base}${PREVIEW_PREFIX}${label}/`
    : `${protocol}//${label}.${base}`
}

const FIRST = [
  'quiet',
  'brave',
  'sunny',
  'tidal',
  'sandy',
  'misty',
  'lucky',
  'swift',
  'calm',
  'bright',
  'coral',
  'amber',
  'mellow',
  'nimble',
  'gentle',
  'salty',
]
const SECOND = [
  'otter',
  'crab',
  'heron',
  'seal',
  'shell',
  'reef',
  'gull',
  'clam',
  'kelp',
  'puffin',
  'squid',
  'urchin',
  'shrimp',
  'dolphin',
  'oyster',
  'tern',
]

/** A fresh name for the page to offer, such as `quiet-otter-4821`. */
export function suggestName() {
  const [a, b, c] = crypto.getRandomValues(new Uint32Array(3))
  const digits = String(c % 10_000).padStart(4, '0')
  return `${FIRST[a % FIRST.length]}-${SECOND[b % SECOND.length]}-${digits}`
}
