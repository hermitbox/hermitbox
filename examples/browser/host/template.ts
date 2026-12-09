/**
 * Makes the demo's template on a Hermitbox host from the host's built-in `browser` template
 * (Chromium behind the sandbox agent's DevTools access): the same snapshot, with a start that
 * first links Chromium's profile into the sandbox's own data, so cookies and sign-ins outlive a
 * stop as its files do. Run once per host, from this directory, after the CLI made `browser`:
 *
 *   hermitbox template create browser
 *   HERMITBOX_API_URL=… HERMITBOX_API_KEY=… bun host/template.ts
 *
 * Not for: the host itself (README.md, "Run it").
 */
import { TEMPLATE } from '../src/limits.ts'

/** The template whose snapshot and start this one takes. */
const BASE = 'browser'

/** The browser template keeps Chromium's profile in its tool directory, which a stop clears; the
 * profile lives in the sandbox's data instead, and a lock left by a stopped Chromium is removed. */
export const PROFILE_START = [
  'P=/data/chromium',
  'mkdir -p "$P"',
  'rm -f "$P"/Singleton*',
  'ln -sfn "$P" "$HERMITBOX_TOOL_DIRECTORY/chromium"',
].join(' && ')

type Version = { version: number; snapshot: string; start?: string }

const url = process.env.HERMITBOX_API_URL?.replace(/\/$/, '')
const key = process.env.HERMITBOX_API_KEY
if (!url || !key) throw new Error('Set HERMITBOX_API_URL and HERMITBOX_API_KEY')

async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok)
    throw new Error(
      `${path} answered ${response.status}: ${await response.text()}`,
    )
  return (await response.json()) as T
}

const { versions } = await call<{ versions: Version[] }>(
  `/v1/templates/${BASE}/versions`,
)
// Newest first, as the API lists them.
const base = versions[0]
if (!base?.start)
  throw new Error(
    `The host has no '${BASE}' template; make it with: hermitbox template create ${BASE}`,
  )
const made = await call<Version>(`/v1/templates/${TEMPLATE}/versions`, {
  snapshot: base.snapshot,
  start: `${PROFILE_START} && ${base.start}`,
})
console.log(
  `${TEMPLATE} version ${made.version}, from ${BASE} version ${base.version}`,
)
