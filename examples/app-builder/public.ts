// SPDX-License-Identifier: Apache-2.0
/** The app builder opened to anyone on the internet, as one server can afford: a Turnstile check
 * before any sandbox is made, an allowance of new apps per address, a cap on apps alive at once,
 * a lifetime after which an app and every sandbox and snapshot it made are deleted, and the units
 * and egress its sandboxes get. Everything here comes from the environment and is off unless set.
 * Not for where it listens or the password (hosting.ts), nor for making the sandboxes
 * (project.ts). */
import { existsSync, statfsSync } from 'node:fs'
import { dirname } from 'node:path'
import { StatusCodes } from 'http-status-codes'

/** Cloudflare's server-side check of a Turnstile token, as its documentation names it. */
export const SITEVERIFY =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify'

export type Limits = {
  turnstile?: { siteKey: string; secret: string }
  /** The header a fronting proxy puts the visitor's address in, such as `cf-connecting-ip`. */
  clientIpHeader?: string
  /** Apps alive at once, across everyone. */
  maxProjects?: number
  /** New apps (and forks) one address may make in an hour. */
  perAddress?: number
  /** Minutes an app lives; then it is deleted with its sandboxes and snapshots. */
  lifetimeMinutes?: number
  /** Units each sandbox asks for. */
  units?: number
  /** The only hosts a sandbox reaches; unset, it reaches what the host allows. */
  egress?: string[]
  /** Free bytes the state directory's disk must keep before another app is made. */
  minFreeBytes?: number
  /** Whether a visitor may paste a model key for one turn. */
  visitorKeys: boolean
  /** Whether an export may push to a remote the visitor names. */
  push: boolean
}

function count(value: string | undefined, name: string) {
  if (value === undefined || value === '') return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`${name} is a whole number above 0`)
  return n
}

export function limits(env: Record<string, string | undefined>): Limits {
  const siteKey = env.APP_BUILDER_TURNSTILE_SITE_KEY?.trim()
  const secret = env.APP_BUILDER_TURNSTILE_SECRET?.trim()
  if (Boolean(siteKey) !== Boolean(secret))
    throw new Error(
      'Set both APP_BUILDER_TURNSTILE_SITE_KEY and APP_BUILDER_TURNSTILE_SECRET, or neither',
    )
  const open = Boolean(siteKey)
  const egress = env.APP_BUILDER_EGRESS?.split(',')
    .map((host) => host.trim())
    .filter(Boolean)
  const free = count(env.APP_BUILDER_MIN_FREE_GB, 'APP_BUILDER_MIN_FREE_GB')
  return {
    turnstile: siteKey && secret ? { siteKey, secret } : undefined,
    clientIpHeader: env.APP_BUILDER_CLIENT_IP_HEADER?.trim().toLowerCase(),
    maxProjects: count(
      env.APP_BUILDER_MAX_PROJECTS,
      'APP_BUILDER_MAX_PROJECTS',
    ),
    perAddress: count(env.APP_BUILDER_PER_IP, 'APP_BUILDER_PER_IP'),
    lifetimeMinutes: count(
      env.APP_BUILDER_LIFETIME_MINUTES,
      'APP_BUILDER_LIFETIME_MINUTES',
    ),
    units: count(env.APP_BUILDER_UNITS, 'APP_BUILDER_UNITS'),
    egress: egress?.length ? egress : undefined,
    minFreeBytes: free === undefined ? undefined : free * 1024 ** 3,
    // Open to anyone, a visitor brings their own key and nobody pushes from this machine.
    visitorKeys: open,
    push: !open,
  }
}

/** When an app made at `createdAt` is deleted. */
export function expiry(createdAt: string, minutes: number) {
  const at = new Date(createdAt)
  at.setMinutes(at.getMinutes() + minutes)
  return at
}

/** Whole minutes an app made at `createdAt` has left, at least one. */
export function minutesLeft(createdAt: string, minutes: number, now: Date) {
  const start = new Date(createdAt).getTime()
  const end = expiry(createdAt, minutes).getTime()
  return Math.max(
    1,
    Math.ceil((minutes * (end - now.getTime())) / (end - start)),
  )
}

/** How many apps an address made in the last hour, forgetting older ones. */
export class Allowance {
  #made = new Map<string, Date[]>()
  constructor(private perHour: number) {}
  take(address: string, now = new Date()) {
    const hourAgo = new Date(now)
    hourAgo.setHours(hourAgo.getHours() - 1)
    const recent = (this.#made.get(address) ?? []).filter((at) => at > hourAgo)
    if (recent.length >= this.perHour) {
      this.#made.set(address, recent)
      return false
    }
    this.#made.set(address, [...recent, now])
    return true
  }
}

/** The visitor's address: the fronting proxy's header when one is configured, else the socket's. */
export function clientAddress(
  request: Request,
  header: string | undefined,
  socket: string | undefined,
) {
  return (header && request.headers.get(header)?.trim()) || socket || 'unknown'
}

/** Whether Cloudflare accepts this Turnstile token for this address. */
export async function verifyTurnstile(
  secret: string,
  token: unknown,
  address: string,
  fetcher: typeof fetch = fetch,
) {
  if (typeof token !== 'string' || !token) return false
  const form = new FormData()
  form.set('secret', secret)
  form.set('response', token)
  if (address !== 'unknown') form.set('remoteip', address)
  const answer = await fetcher(SITEVERIFY, { method: 'POST', body: form })
  if (answer.status !== StatusCodes.OK) return false
  const result = (await answer.json().catch(() => ({}))) as {
    success?: boolean
  }
  return result.success === true
}

/** Free bytes on the disk that holds `path`, or would hold it once it is made. */
export function freeBytes(path: string) {
  let at = path
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at)
  const stats = statfsSync(at)
  return stats.bavail * stats.bsize
}

/** The agent a pasted key signs in, and the variable it goes in, read from the key's own prefix
 * as each provider prints it. Anything else is refused. */
export function visitorAgent(
  key: string,
): { agent: 'claude' | 'codex'; keys: Record<string, string> } | undefined {
  if (key.startsWith('sk-ant-oat'))
    return { agent: 'claude', keys: { CLAUDE_CODE_OAUTH_TOKEN: key } }
  if (key.startsWith('sk-ant-'))
    return { agent: 'claude', keys: { ANTHROPIC_API_KEY: key } }
  if (key.startsWith('sk-'))
    return { agent: 'codex', keys: { OPENAI_API_KEY: key } }
  return undefined
}
