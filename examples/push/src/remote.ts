// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One Durable Object per remote name: whether a person confirmed it, its
 * versions (each a preview sandbox and its public address), one push at a
 * time, and when it all ends. Every push and every visit moves that end to
 * a day later, never past the remote's maximum age; its alarm then deletes
 * the sandboxes, the Artifacts repository and itself. It also keeps each
 * visitor's own copy, the copies made ahead of visitors, and the moments
 * visitors passed on; the same alarm stops copies nobody is using.
 *
 * It is not for building: `git.ts` builds and tells it what it made.
 */
import { DurableObject } from 'cloudflare:workers'
import { Hermitbox, HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_MS, SECOND_MS } from '../../../control/src/durations.ts'
import type { Limits } from './limits.ts'
import { type Update, ZERO_ID } from './pkt.ts'
import type { Run } from './preview.ts'
import { type Copy, type Moment, type Pooled, quiet } from './visitor.ts'

export type Version = {
  n: number
  sandbox: string
  /** The sandbox's own address at the host's edge, which previews proxy to. */
  origin: string
  commit: string
  stack: string
  /** The image its sandbox was first made from; a fork keeps it. */
  image?: string
  /** From the push arriving to the preview answering. */
  ms: number
  at: number
  /** The snapshot visitors' copies are forked from, and how they run. */
  snapshot?: string
  run?: Run
  /** When it last served a request, and whether the alarm stopped it for
   * going quiet (its files kept, its memory freed). */
  usedAt?: number
  stopped?: boolean
  /** When a visit last gave its sandbox more time, so a burst of requests
   * asks Hermitbox once. */
  extendedAt?: number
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
  /** The refs Artifacts holds for this remote, as pushes left them. */
  refs?: Record<string, string>
  /** Each visitor's own copy, by the visitor's cookie. */
  copies?: Record<string, Copy>
  /** Copies made and stopped ahead of visitors. */
  pool?: Pooled[]
  moments?: Record<string, Moment>
  /** Sandboxes nobody visits any more that a moment still needs. */
  kept?: string[]
  /** Seconds a copy runs without a request before the alarm stops it. */
  copyIdleS?: number
  /** The same for a version's preview. */
  previewIdleS?: number
}

/** A remote's previews as idle records, by version number. */
function previews(state: State) {
  return Object.fromEntries(
    state.versions.map((version) => [
      String(version.n),
      { at: version.usedAt ?? version.at, running: !version.stopped },
    ]),
  )
}

/** The copies and previews past their idle time, and when the next one
 * goes quiet. */
function idle(state: State, now: number) {
  const copies = quiet(state.copies ?? {}, state.copyIdleS ?? 0, now)
  const versions = quiet(previews(state), state.previewIdleS ?? 0, now)
  return {
    copies: copies.stop,
    versions: versions.stop.map(Number),
    next: Math.min(copies.next ?? Infinity, versions.next ?? Infinity),
  }
}

/** The answer to a visitor without a copy that asks for one: the pooled
 * copy to start, or that it should fork one; `wait` while another request
 * of the same visitor is already making it. */
export type Claim =
  | { kind: 'have'; copy: Copy }
  | { kind: 'make'; pooled?: Pooled }
  | { kind: 'wait' }

/** A push that hasn't finished after this is taken as lost. */
const STALE_BUILD_MS = 20 * MINUTE_MS
/** How often visits give a preview more time. */
const EXTEND_EVERY_MS = 10 * MINUTE_MS
/** How often a visit to a copy is written down; the idle stop is minutes. */
const TOUCH_EVERY_MS = 30 * SECOND_MS
/** How long a visitor's copy is taken as being made by another request. */
const MAKING_MS = MINUTE_MS
/** The moments a remote keeps; past it the oldest is dropped. */
const MOMENTS = 20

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
  /** Copies being made, by visitor, in memory: a second request while one
   * is making waits for it instead of making another. */
  #making = new Map<string, number>()
  async #write(state: State) {
    await this.ctx.storage.put('state', state)
    const now = Date.now()
    const due = idle(state, now)
    // A copy or preview already past its idle time is stopped now, whatever
    // else this write was for.
    await this.ctx.storage.setAlarm(
      due.copies.length || due.versions.length
        ? now
        : Math.min(state.expiresAt, due.next),
    )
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
    state.versions.push({ ...version, n, usedAt: now, extendedAt: now })
    state.previewIdleS = limits.idleS
    const dropped = state.versions.splice(
      0,
      Math.max(0, state.versions.length - limits.versions),
    )
    state.expiresAt = this.#until(state, limits, now)
    await this.#write(state)
    return { n, dropped }
  }

  /** A visit to version `n` (0 for the newest): which version it is, and
   * whether its sandbox should be given more time now. */
  async visit(n: number, limits: Limits, visitor?: string, now = Date.now()) {
    const state = await this.#read()
    if (!state) return
    const version = n
      ? state.versions.find((each) => each.n === n)
      : state.versions.at(-1)
    if (!version) return { state }
    // Each version's sandbox has its own lifetime, so each is extended on
    // its own visits; the remote's end moves with any of them.
    const extend =
      !version.extendedAt || version.extendedAt < now - EXTEND_EVERY_MS
    let changed = extend
    // A visit to the shared preview keeps it from going quiet.
    if (!visitor && (version.usedAt ?? 0) < now - TOUCH_EVERY_MS) {
      version.usedAt = now
      state.previewIdleS = limits.idleS
      changed = true
    }
    if (extend) {
      version.extendedAt = now
      state.expiresAt = this.#until(state, limits, now)
    }
    const copy = visitor ? state.copies?.[visitor] : undefined
    let copyExtendS = 0
    if (copy && copy.at < now - TOUCH_EVERY_MS) {
      copy.at = now
      changed = true
    }
    if (copy && copy.extendedAt < now - EXTEND_EVERY_MS) {
      copy.extendedAt = now
      copyExtendS = limits.keepS
      changed = true
    }
    if (changed) await this.#write(state)
    return {
      state,
      version,
      copy,
      copyExtendS,
      extendS: extend ? Math.floor((state.expiresAt - now) / SECOND_MS) : 0,
    }
  }

  /** A visitor's copy, or what to do to give them one: a pooled copy of
   * version `n` (taken from the pool here), a fork, or a wait while
   * another of their requests makes it. With `replace`, a visitor who has
   * a copy is given what to make too, and the caller swaps it in. */
  async claim(
    visitor: string,
    n: number,
    replace = false,
    now = Date.now(),
  ): Promise<Claim> {
    const state = await this.#read()
    const copy = state?.copies?.[visitor]
    if (copy && !replace) return { kind: 'have', copy }
    const making = this.#making.get(visitor)
    if (making && making > now - MAKING_MS) return { kind: 'wait' }
    this.#making.set(visitor, now)
    if (!state) return { kind: 'make' }
    const at = (state.pool ?? []).findIndex((each) => each.n === n)
    if (at < 0) return { kind: 'make' }
    const [pooled] = (state.pool ?? []).splice(at, 1)
    await this.#write(state)
    return { kind: 'make', pooled }
  }

  /** Records the copy made for a visitor, or that making it failed. */
  async made(visitor: string, copy: Copy | undefined, limits: Limits) {
    this.#making.delete(visitor)
    const state = await this.#read()
    if (!state || !copy) return
    state.copies = { ...state.copies, [visitor]: copy }
    state.copyIdleS = limits.copyIdleS
    await this.#write(state)
  }

  /** Marks a stopped copy running again, as the Worker starts it. */
  async started(visitor: string, now = Date.now()) {
    const state = await this.#read()
    const copy = state?.copies?.[visitor]
    if (!state || !copy) return
    copy.running = true
    copy.at = now
    await this.#write(state)
  }

  /** Forgets a visitor's copy and gives back the sandbox to delete, or
   * nothing when a moment still needs it (it is stopped and kept). */
  async drop(visitor: string) {
    const state = await this.#read()
    const copy = state?.copies?.[visitor]
    if (!state || !copy) return {}
    delete state.copies?.[visitor]
    const needed = Object.values(state.moments ?? {}).some(
      (moment) => moment.sandbox === copy.sandbox,
    )
    if (needed) state.kept = [...(state.kept ?? []), copy.sandbox]
    await this.#write(state)
    return needed ? { stop: copy.sandbox } : { remove: copy.sandbox }
  }

  /** Records the snapshot a version's copies are made from, and gives
   * back the pooled copies of older versions, for the caller to delete. */
  async copyable(n: number, snapshot: string, run: Run) {
    const state = await this.#read()
    const version = state?.versions.find((each) => each.n === n)
    if (!state || !version) return []
    version.snapshot = snapshot
    version.run = run
    const stale = (state.pool ?? []).filter((each) => each.n !== n)
    state.pool = (state.pool ?? []).filter((each) => each.n === n)
    await this.#write(state)
    return stale
  }

  /** How many copies of version `n` the pool lacks. */
  async poolNeeds(n: number, limits: Limits) {
    const state = await this.#read()
    if (!state || state.versions.at(-1)?.n !== n) return 0
    const have = (state.pool ?? []).filter((each) => each.n === n).length
    return Math.max(0, limits.copyPool - have)
  }

  /** Adds a made copy to the pool, or says it is no longer wanted (a newer
   * version came) so the caller deletes it. */
  async pooled(copy: Pooled) {
    const state = await this.#read()
    if (!state || state.versions.at(-1)?.n !== copy.n) return false
    state.pool = [...(state.pool ?? []), copy]
    await this.#write(state)
    return true
  }

  /** Records a moment and gives back its id, and the snapshot of the
   * oldest moment when there are too many, for the caller to delete. */
  async addMoment(moment: Moment) {
    const state = await this.#read()
    if (!state) throw new Error('No such remote')
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
    const moments = Object.entries({ ...state.moments, [id]: moment }).sort(
      (a, b) => a[1].at - b[1].at,
    )
    const dropped = moments.splice(0, Math.max(0, moments.length - MOMENTS))
    state.moments = Object.fromEntries(moments)
    await this.#write(state)
    return { id, dropped: dropped.map(([, each]) => each) }
  }

  async moment(id: string) {
    return (await this.#read())?.moments?.[id]
  }

  /** Marks copies and previews stopped once the alarm has stopped them. */
  async stopped(visitors: string[], versions: number[] = []) {
    const state = await this.#read()
    if (!state) return
    for (const visitor of visitors) {
      const copy = state.copies?.[visitor]
      if (copy) copy.running = false
    }
    for (const version of state.versions)
      if (versions.includes(version.n)) version.stopped = true
    await this.#write(state)
  }

  /** Marks a stopped preview running again, as the Worker starts it. */
  async previewStarted(n: number, now = Date.now()) {
    const state = await this.#read()
    const version = state?.versions.find((each) => each.n === n)
    if (!state || !version) return
    version.stopped = false
    version.usedAt = now
    await this.#write(state)
  }

  /** Stops the copies nobody is using; at the remote's end, deletes its
   * sandboxes, its repository, then itself. */
  async alarm() {
    const state = await this.#read()
    if (!state) return
    const hb = client(this.env)
    if (Date.now() < state.expiresAt) {
      const due = idle(state, Date.now())
      const stop = async (sandbox: string) =>
        hb
          .sandbox(sandbox, { wake: false })
          .then((box) => box.stop())
          .then(
            () => true,
            // A sandbox that is already gone needs no stop.
            (error) =>
              error instanceof HermitboxError &&
              error.status === StatusCodes.NOT_FOUND,
          )
      const done: string[] = []
      for (const visitor of due.copies) {
        const copy = state.copies?.[visitor]
        if (copy && (await stop(copy.sandbox))) done.push(visitor)
      }
      const doneVersions: number[] = []
      for (const n of due.versions) {
        const version = state.versions.find((each) => each.n === n)
        if (version && (await stop(version.sandbox))) doneVersions.push(n)
      }
      await this.stopped(done, doneVersions)
      // A stop Hermitbox refused is tried again in a minute.
      if (
        done.length < due.copies.length ||
        doneVersions.length < due.versions.length
      )
        await this.ctx.storage.setAlarm(Date.now() + MINUTE_MS)
      return
    }
    for (const sandbox of [
      ...Object.values(state.copies ?? {}).map((copy) => copy.sandbox),
      ...(state.pool ?? []).map((pooled) => pooled.sandbox),
      ...(state.kept ?? []),
    ])
      await removeSandbox(hb, sandbox)
    for (const version of state.versions)
      await removeSandbox(hb, version.sandbox)
    await this.env.ARTIFACTS.delete(state.name).catch(() => false)
    await this.ctx.storage.deleteAll()
  }
}
