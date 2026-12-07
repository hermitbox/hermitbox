// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Each visitor's own copy of a preview. A browser that opens a preview link
 * gets a sandbox of its own, forked from the version's snapshot (or started
 * from the pool made ahead of it), with the app's data as the push left it.
 * Its pages carry a bar with two buttons: pass on this moment, which
 * snapshots the copy into a link whose every visitor gets a copy of that
 * moment, and start over. When every copy allowed is running, or the
 * version has nothing to copy from, the visitor gets the shared preview and
 * a sentence saying why.
 *
 * It is not for sending requests on (`proxy.ts`), for the records
 * (`remote.ts`) or for the pure parts (`visitor.ts`).
 */
import type { Hermitbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { HOUR_S, SECOND_MS } from '../../../control/src/durations.ts'
import type { Env } from './env.ts'
import type { Limits } from './limits.ts'
import { COPY_LABEL, copyFrom, originOf, type Run } from './preview.ts'
import { forward } from './proxy.ts'
import { client, removeSandbox, type Version } from './remote.ts'
import {
  type Bar,
  barHtml,
  type Copy,
  choose,
  isNavigation,
  MOMENT_PATH,
  momentPage,
  newVisitor,
  type Place,
  type Pooled,
  RESERVED,
  readVisitor,
  START_OVER_PATH,
  serves,
  visitorCookie,
} from './visitor.ts'

/** How long a second request waits while the visitor's copy is made. */
const MAKE_WAIT_MS = 30 * SECOND_MS
const MAKE_POLL_MS = SECOND_MS / 2

type Visit = {
  request: Request
  env: Env
  ctx: ExecutionContext
  limits: Limits
  /** The remote's name and the version asked for (0 for the newest). */
  name: string
  wanted: number
  /** The edge's domain a Vite app is told to answer. */
  allowed: string
  /** The newest version's address, which a moment's link is on. */
  newest: string
  /** The visitor's address, for the copies one address may make an hour,
   * and whether the request carried our own check key. */
  address: string
  checked: boolean
}

const remoteOf = (env: Env, name: string) =>
  env.REMOTE.get(env.REMOTE.idFromName(name))

/** The states of a copy that holds memory. */
const LIVE = new Set(['starting', 'running', 'restoring'])

/** Copies running now, every remote together. */
export async function running(hb: Hermitbox) {
  return (await hb.sandboxes({ labels: COPY_LABEL })).filter((each) =>
    LIVE.has(each.state),
  ).length
}

/** Lets go of a visitor's copy: deleted, or stopped and kept when a moment
 * still needs its snapshot. */
async function release(visit: Visit, hb: Hermitbox, visitor: string) {
  const dropped = await remoteOf(visit.env, visit.name).drop(visitor)
  if (dropped.remove) visit.ctx.waitUntil(removeSandbox(hb, dropped.remove))
  if (dropped.stop)
    visit.ctx.waitUntil(
      hb
        .sandbox(dropped.stop, { wake: false })
        .then((box) => box.stop())
        .catch(() => undefined),
    )
}

/** Deletes a moment's snapshot, which no new copy can be made from. */
async function forget(hb: Hermitbox, snapshot: string, sandbox: string) {
  const box = await hb.sandbox(sandbox, { wake: false })
  const found = (await box.snapshots()).find((each) => each.id === snapshot)
  await found?.delete()
}

const gateOf = (env: Env) => env.GATE.get(env.GATE.idFromName('gate'))

/** A place for a copy to run, from the gate, which takes every request in
 * turn: under the cap with the copies still starting counted, and, for a
 * new copy, within its address's hour (our own checks skip that). */
async function place(visit: Visit, hb: Hermitbox, fresh: boolean) {
  return gateOf(visit.env).place(
    fresh && !visit.checked ? visit.address : undefined,
    await running(hb),
    visit.limits,
  )
}

/** Ends a place's hold, once its copy runs or failed to. */
function placed(visit: Visit, token: string | undefined) {
  if (token)
    visit.ctx.waitUntil(
      gateOf(visit.env)
        .placed(token)
        .catch(() => undefined),
    )
}

/** What a copy is made from: a version's snapshot or a moment's. */
type Source = {
  snapshot: string
  n: number
  commit: string
  run: Run
  moment?: string
}

/** Makes a copy and starts it: a pooled one, or a fork of `source`. */
async function make(
  hb: Hermitbox,
  visit: Visit,
  source: Source,
  pooled: Pooled | undefined,
): Promise<Copy> {
  const now = Date.now()
  if (pooled) {
    const box = await hb.sandbox(pooled.sandbox, { wake: false })
    // Its lifetime ran from when it was pooled; the visitor's runs from now.
    await box.setTtl(visit.limits.keepS)
    await box.start()
    return {
      sandbox: pooled.sandbox,
      origin: pooled.origin,
      n: pooled.n,
      commit: source.commit,
      run: source.run,
      at: now,
      running: true,
      extendedAt: now,
    }
  }
  const box = await copyFrom(
    hb,
    source.snapshot,
    visit.name,
    source.commit,
    source.run,
    visit.limits,
    visit.allowed,
    true,
  )
  return {
    sandbox: box.id,
    origin: await originOf(box),
    n: source.n,
    commit: source.commit,
    run: source.run,
    moment: source.moment,
    at: now,
    running: true,
    extendedAt: now,
  }
}

/** Fills the pool of a remote's newest version up to its size. */
export async function refill(
  env: Env,
  name: string,
  version: Version,
  limits: Limits,
  allowed: string,
) {
  if (!version.snapshot || !version.run) return
  const hb = client(env)
  const remote = remoteOf(env, name)
  for (let need = await remote.poolNeeds(version.n, limits); need > 0; need--) {
    const box = await copyFrom(
      hb,
      version.snapshot,
      name,
      version.commit,
      version.run,
      limits,
      allowed,
      false,
    )
    const pooled = {
      sandbox: box.id,
      origin: await originOf(box),
      n: version.n,
    }
    if (!(await remote.pooled(pooled))) {
      await removeSandbox(hb, box.id)
      return
    }
  }
}

/** The answer, with the bar at the end of an HTML page. */
function withBar(answer: Response, bar: Bar, cookie?: string) {
  const reply = new Response(answer.body, answer)
  if (cookie) reply.headers.append('set-cookie', cookie)
  // The copy's own answers must not be shared between visitors by a cache.
  reply.headers.set('cache-control', 'private, no-store')
  if (!(reply.headers.get('content-type') ?? '').includes('text/html'))
    return reply
  // At the document's end, which every page has, where a closing body tag
  // is optional; a browser puts what follows the page into its body.
  return new HTMLRewriter()
    .onDocument({
      end(end) {
        end.append(barHtml(bar), { html: true })
      },
    })
    .transform(reply)
}

const redirect = (to: string, cookie?: string) => {
  const headers = new Headers({ location: to })
  if (cookie) headers.append('set-cookie', cookie)
  return new Response(null, { status: StatusCodes.SEE_OTHER, headers })
}

/**
 * A visit to a preview host, answered by the visitor's own copy where they
 * have one or can get one. `shared` answers with the version's shared
 * preview, for the request's own path or for `path`.
 */
export async function visitCopy(
  visit: Visit,
  shared: (path?: string) => Promise<Response>,
): Promise<Response> {
  const { request, env, ctx, limits } = visit
  const url = new URL(request.url)
  let visitor = readVisitor(request)
  if (url.pathname.startsWith(RESERVED))
    return reserved(visit, visitor, url, shared)
  const remote = remoteOf(env, visit.name)
  const seen = await remote.visit(visit.wanted, limits, visitor)
  if (!seen?.version) return shared()
  const { state, version } = seen
  // The version's own sandbox is what copies are forked from and the
  // fallback, so visits keep it as long as they keep the remote.
  if (seen.extendS)
    ctx.waitUntil(
      client(env)
        .sandbox(version.sandbox, { wake: false })
        .then((box) => box.setTtl(seen.extendS))
        .catch(() => undefined),
    )
  // The visitor's copy gets the day the visit recorded, whatever answers.
  const own = seen.copy
  if (own && seen.copyExtendS)
    ctx.waitUntil(
      client(env)
        .sandbox(own.sandbox, { wake: false })
        .then((box) => box.setTtl(seen.copyExtendS))
        .catch(() => undefined),
    )
  let copy = serves(seen.copy, visit.wanted) ? seen.copy : undefined
  // A visitor who keeps using their copy keeps their cookie as long.
  let cookie =
    copy && visitor && seen.copyExtendS
      ? visitorCookie(visitor, limits.keepS)
      : undefined
  const hours = Math.round(limits.keepS / HOUR_S)
  const others = () =>
    Object.keys(state.copies ?? {}).filter((each) => each !== visitor).length
  if (!copy) {
    if (!isNavigation(request)) return shared()
    if (!visitor) {
      visitor = newVisitor()
      cookie = visitorCookie(visitor, limits.keepS)
    }
    const hb = client(env)
    // A copy of another version is replaced by one of this link's version,
    // once that one is made.
    const claim = await remote.claim(visitor, version.n, Boolean(seen.copy))
    if (claim.kind === 'wait') return waitForCopy(visit, visitor, shared)
    if (claim.kind === 'have') copy = claim.copy
    else {
      const copyable = Boolean(version.snapshot && version.run)
      const given: { place: Place; token?: string } = copyable
        ? await place(visit, hb, true)
        : { place: 'ok' }
      const choice = choose({
        place: given.place,
        pool: claim.pooled ? [claim.pooled] : [],
        n: version.n,
        copyable,
      })
      if (choice.kind === 'shared') {
        await remote.made(visitor, undefined, limits)
        if (claim.pooled && !(await remote.pooled(claim.pooled)))
          ctx.waitUntil(removeSandbox(hb, claim.pooled.sandbox))
        return withBar(
          await shared(),
          { kind: 'shared', reason: choice.reason, cap: limits.copies },
          cookie,
        )
      }
      try {
        copy = await make(
          hb,
          visit,
          {
            snapshot: version.snapshot as string,
            n: version.n,
            commit: version.commit,
            run: version.run as Run,
          },
          choice.kind === 'pool' ? choice.pooled : undefined,
        )
      } catch {
        placed(visit, given.token)
        await remote.made(visitor, undefined, limits)
        return withBar(
          await shared(),
          { kind: 'shared', reason: 'full', cap: limits.copies },
          cookie,
        )
      }
      placed(visit, given.token)
      if (seen.copy) await release(visit, hb, visitor)
      await remote.made(visitor, copy, limits)
      if (choice.kind === 'pool')
        ctx.waitUntil(
          refill(env, visit.name, version, limits, visit.allowed).catch(
            () => undefined,
          ),
        )
    }
  } else if (!copy.running) {
    const hb = client(env)
    // A stopped copy starting again takes a place like a new one.
    const given = await place(visit, hb, false)
    if (given.place !== 'ok')
      return withBar(
        await shared(),
        { kind: 'shared', reason: 'full', cap: limits.copies },
        cookie,
      )
    await hb
      .sandbox(copy.sandbox, { wake: false })
      .then((box) => box.start())
      .catch(() => undefined)
    placed(visit, given.token)
    await remote.started(visitor as string)
  }
  const answer = await forward(request, env, ctx, copy.origin, copy.sandbox)
  if (!answer) {
    // Its lifetime ended: the next visit makes a fresh one.
    await remote.drop(visitor as string)
    return redirect(url.pathname + url.search, cookie)
  }
  if (answer.webSocket) return answer
  return withBar(
    answer,
    { kind: 'own', others: others(), hours, moment: Boolean(copy.moment) },
    cookie,
  )
}

/** A second page of a visitor whose copy another request is making: it
 * waits for that copy, then goes to it. */
async function waitForCopy(
  visit: Visit,
  visitor: string,
  shared: (path?: string) => Promise<Response>,
) {
  const remote = remoteOf(visit.env, visit.name)
  const until = Date.now() + MAKE_WAIT_MS
  while (Date.now() < until) {
    await scheduler.wait(MAKE_POLL_MS)
    const state = await remote.state()
    if (state?.copies?.[visitor]) {
      const url = new URL(visit.request.url)
      return redirect(url.pathname + url.search)
    }
  }
  return shared()
}

/** The Worker's own paths under a preview host: the bar's two buttons and
 * a moment's link. */
async function reserved(
  visit: Visit,
  visitor: string | undefined,
  url: URL,
  shared: (path?: string) => Promise<Response>,
) {
  const { request, env, ctx, limits } = visit
  const remote = remoteOf(env, visit.name)
  const hb = client(env)
  if (url.pathname === START_OVER_PATH && request.method === 'POST') {
    if (visitor) await release(visit, hb, visitor)
    return redirect('/')
  }
  if (url.pathname === MOMENT_PATH && request.method === 'POST') {
    const copy = visitor ? (await remote.state())?.copies?.[visitor] : undefined
    if (!copy) return redirect('/')
    // A snapshot restarts the copy; its files, the data, come back whole.
    const box = await hb.sandbox(copy.sandbox, { wake: false })
    const snapshot = await box.snapshot()
    const { id, dropped } = await remote.addMoment({
      snapshot: snapshot.id,
      sandbox: copy.sandbox,
      n: copy.n,
      commit: copy.commit,
      run: copy.run,
      at: Date.now(),
    })
    for (const old of dropped)
      ctx.waitUntil(
        forget(hb, old.snapshot, old.sandbox).catch(() => undefined),
      )
    const link = new URL(`${MOMENT_PATH}/${id}`, visit.newest)
    return new Response(momentPage(link.href), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
      },
    })
  }
  const id = url.pathname.slice(MOMENT_PATH.length + 1)
  if (url.pathname.startsWith(`${MOMENT_PATH}/`) && request.method === 'GET') {
    const moment = await remote.moment(id)
    const state = await remote.state()
    if (!moment) return shared('/')
    const fresh = visitor ?? newVisitor()
    const cookie = visitor ? undefined : visitorCookie(fresh, limits.keepS)
    // The visitor's copy now, kept until the moment's copy is made.
    const had = Boolean(state?.copies?.[fresh])
    const claim = await remote.claim(fresh, -1, had)
    if (claim.kind !== 'make') return redirect('/', cookie)
    const given = await place(visit, hb, true)
    const choice = choose({
      place: given.place,
      pool: [],
      n: moment.n,
      copyable: true,
    })
    if (choice.kind === 'shared') {
      await remote.made(fresh, undefined, limits)
      return withBar(
        await shared('/'),
        { kind: 'shared', reason: choice.reason, cap: limits.copies },
        cookie,
      )
    }
    try {
      const copy = await make(hb, visit, { ...moment, moment: id }, undefined)
      placed(visit, given.token)
      if (had) await release(visit, hb, fresh)
      await remote.made(fresh, copy, limits)
    } catch {
      placed(visit, given.token)
      await remote.made(fresh, undefined, limits)
      return withBar(
        await shared('/'),
        { kind: 'shared', reason: 'full', cap: limits.copies },
        cookie,
      )
    }
    return redirect('/', cookie)
  }
  return new Response(null, { status: StatusCodes.NOT_FOUND })
}
