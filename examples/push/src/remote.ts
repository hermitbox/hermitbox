// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One Durable Object per remote name: whether a person confirmed it, its
 * versions (each a preview sandbox and its public address), one push at a
 * time, and when it all ends. Every push and every visit moves that end to
 * a day later, never past the remote's maximum age; its alarm then deletes
 * the sandboxes, the Artifacts repository and itself.
 *
 * It is not for building: `git.ts` builds and tells it what it made.
 */
import { DurableObject } from 'cloudflare:workers'
import { Hermitbox } from 'hermitbox'
import { MINUTE_MS, SECOND_MS } from '../../../control/src/durations.ts'
import type { Limits } from './limits.ts'
import { type Update, ZERO_ID } from './pkt.ts'

export type Version = {
  n: number
  sandbox: string
  /** The sandbox's own address at the host's edge, which previews proxy to. */
  origin: string
  commit: string
  stack: string
  /** From the push arriving to the preview answering. */
  ms: number
  at: number
}

export type State = {
  name: string
  confirmed: boolean
  /** The code in a first push's confirm link, until it is used. */
  code?: string
  createdAt: number
  expiresAt: number
  /** When a push started building, while one is. */
  busy?: number
  versions: Version[]
  /** When a visit last gave the sandbox more time, so a burst of requests
   * asks Hermitbox once. */
  extendedAt?: number
  /** The refs Artifacts holds for this remote, as pushes left them. */
  refs?: Record<string, string>
}

/** A push that hasn't finished after this is taken as lost. */
const STALE_BUILD_MS = 20 * MINUTE_MS
/** How often visits give a preview more time. */
const EXTEND_EVERY_MS = 10 * MINUTE_MS

/** What a remote uses of the Worker's environment; `env.ts`'s `Env` holds it
 * and the rest. */
export interface RemoteEnv {
  ARTIFACTS: Artifacts
  /** Where Hermitbox's API answers, and a project key for it (a secret). */
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
}

export function client(env: RemoteEnv) {
  return new Hermitbox({
    url: env.HERMITBOX_API_URL,
    key: env.HERMITBOX_API_KEY,
    // The global fetch, called as a plain function (the SDK's own default
    // would call it bound to the client).
    fetch: ((input, init) => fetch(input, init)) as typeof fetch,
  })
}

/** Deletes a sandbox if it is still there. */
export async function removeSandbox(hb: Hermitbox, id: string) {
  try {
    await (await hb.sandbox(id, { wake: false })).delete()
  } catch {
    // Already gone: its lifetime ended first.
  }
}

export class Remote extends DurableObject<RemoteEnv> {
  async #read() {
    return this.ctx.storage.get<State>('state')
  }
  async #write(state: State) {
    await this.ctx.storage.put('state', state)
    await this.ctx.storage.setAlarm(state.expiresAt)
    return state
  }
  /** The latest a remote may end, from `now`: a day after this use, never
   * past its maximum age. */
  #until(state: State, limits: Limits, now: number) {
    return Math.min(
      now + limits.keepS * SECOND_MS,
      state.createdAt + limits.maxAgeS * SECOND_MS,
    )
  }

  async state() {
    return this.#read()
  }

  /** The remote's state, made on its first use. A remote nobody confirms
   * ends when its confirm window does. */
  async open(name: string, limits: Limits, now = Date.now()) {
    const known = await this.#read()
    if (known) return known
    return this.#write({
      name,
      confirmed: false,
      createdAt: now,
      expiresAt: now + 2 * limits.confirmS * SECOND_MS,
      versions: [],
    })
  }

  /** The code for this remote's confirm link, made once. */
  async ask() {
    const state = await this.#read()
    if (!state || state.confirmed) return state?.code
    state.code ??= crypto.randomUUID().replaceAll('-', '')
    await this.#write(state)
    return state.code
  }

  /** Marks the remote confirmed when `code` is its link's. */
  async confirm(code: string, limits: Limits, now = Date.now()) {
    const state = await this.#read()
    if (!state?.code || state.code !== code) return false
    state.confirmed = true
    state.code = undefined
    state.expiresAt = this.#until(state, limits, now)
    await this.#write(state)
    return true
  }

  /** Takes the remote for one push, or says it is already building. */
  async lock(now = Date.now()) {
    const state = await this.#read()
    if (!state) return false
    if (state.busy && state.busy > now - STALE_BUILD_MS) return false
    state.busy = now
    await this.#write(state)
    return true
  }
  async unlock() {
    const state = await this.#read()
    if (!state) return
    state.busy = undefined
    await this.#write(state)
  }

  /** Moves the refs a push's report says Artifacts took (`ok <ref>`). */
  async moved(updates: Update[], report: string[]) {
    const state = await this.#read()
    if (!state) return
    const refs = { ...state.refs }
    for (const update of updates) {
      if (!report.includes(`ok ${update.ref}`)) continue
      if (ZERO_ID.test(update.new)) delete refs[update.ref]
      else refs[update.ref] = update.new
    }
    state.refs = refs
    await this.#write(state)
  }

  /** Records a new version and gives back the ones past `limits.versions`,
   * oldest first, for the caller to delete. */
  async add(version: Omit<Version, 'n'>, limits: Limits, now = Date.now()) {
    const state = await this.#read()
    if (!state) throw new Error('No such remote')
    const n = (state.versions.at(-1)?.n ?? 0) + 1
    state.versions.push({ ...version, n })
    const dropped = state.versions.splice(
      0,
      Math.max(0, state.versions.length - limits.versions),
    )
    state.expiresAt = this.#until(state, limits, now)
    state.extendedAt = now
    await this.#write(state)
    return { n, dropped }
  }

  /** A visit to version `n` (0 for the newest): which version it is, and
   * whether its sandbox should be given more time now. */
  async visit(n: number, limits: Limits, now = Date.now()) {
    const state = await this.#read()
    if (!state) return
    const version = n
      ? state.versions.find((each) => each.n === n)
      : state.versions.at(-1)
    if (!version) return { state }
    const extend = !state.extendedAt || state.extendedAt < now - EXTEND_EVERY_MS
    if (extend) {
      state.extendedAt = now
      state.expiresAt = this.#until(state, limits, now)
      await this.#write(state)
    }
    return {
      state,
      version,
      extendS: extend ? Math.floor((state.expiresAt - now) / SECOND_MS) : 0,
    }
  }

  /** The remote's end: its sandboxes, its repository, then itself. */
  async alarm() {
    const state = await this.#read()
    if (!state) return
    if (Date.now() < state.expiresAt) {
      await this.ctx.storage.setAlarm(state.expiresAt)
      return
    }
    const hb = client(this.env)
    for (const version of state.versions)
      await removeSandbox(hb, version.sandbox)
    await this.env.ARTIFACTS.delete(state.name).catch(() => false)
    await this.ctx.storage.deleteAll()
  }
}
