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
import { COPY_LABEL, copyFrom, originOf } from './preview.ts'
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

/** Copies running now, every remote together. */
export async function running(hb: Hermitbox) {
  return (await hb.sandboxes({ labels: COPY_LABEL, state: 'running' })).length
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

/** Whether this visitor's address may make another copy this hour. */
async function admitted(visit: Visit) {
  if (visit.checked) return true
  const gate = visit.env.GATE.get(visit.env.GATE.idFromName('gate'))
  return gate.admitCopy(visit.address, visit.limits)
}

/** Makes a copy of a version or a moment's snapshot and starts it. */
async function make(
  hb: Hermitbox,
  visit: Visit,
  version: Version,
  snapshot: string,
  pooled: Pooled | undefined,
  moment?: string,
): Promise<Copy> {
  const now = Date.now()
  if (pooled) {
    await (await hb.sandbox(pooled.sandbox, { wake: false })).start()
    return {
      sandbox: pooled.sandbox,
      origin: pooled.origin,
      n: pooled.n,
      at: now,
      running: true,
      extendedAt: now,
    }
  }
  if (!version.run) throw new Error('The version has no run')
  const box = await copyFrom(
    hb,
    snapshot,
    visit.name,
    version.commit,
    version.run,
    visit.limits,
    visit.allowed,
    true,
  )
  return {
    sandbox: box.id,
    origin: await originOf(box),
    n: version.n,
    moment,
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

/** The answer, with the bar at the end of an HTML page's body. */
function withBar(answer: Response, bar: Bar, cookie?: string) {
  const reply = new Response(answer.body, answer)
  if (cookie) reply.headers.append('set-cookie', cookie)
  // The copy's own answers must not be shared between visitors by a cache.
  reply.headers.set('cache-control', 'private, no-store')
  if (!(reply.headers.get('content-type') ?? '').includes('text/html'))
    return reply
  return new HTMLRewriter()
    .on('body', {
      element(body) {
        body.append(barHtml(bar), { html: true })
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
 * preview; it is called with the bar to show, or none for a request that
 * isn't a page.
 */
export async function visitCopy(
  visit: Visit,
  shared: (bar?: Bar) => Promise<Response>,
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
    // A copy of another version: this link wants its own version.
    if (seen.copy) await release(visit, hb, visitor)
    const claim = await remote.claim(visitor, version.n)
    if (claim.kind === 'wait') return waitForCopy(visit, visitor, shared)
    if (claim.kind === 'have') copy = claim.copy
    else {
      const inUse = await running(hb)
      const choice = choose({
        running: inUse,
        admitted: inUse < limits.copies && (await admitted(visit)),
        cap: limits.copies,
        pool: claim.pooled ? [claim.pooled] : [],
        n: version.n,
        copyable: Boolean(version.snapshot && version.run),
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
          version,
          version.snapshot as string,
          choice.kind === 'pool' ? choice.pooled : undefined,
        )
      } catch {
        await remote.made(visitor, undefined, limits)
        return withBar(
          await shared(),
          { kind: 'shared', reason: 'full', cap: limits.copies },
          cookie,
        )
      }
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
    if ((await running(hb)) >= limits.copies)
      return withBar(
        await shared(),
        { kind: 'shared', reason: 'full', cap: limits.copies },
        cookie,
      )
    await hb
      .sandbox(copy.sandbox, { wake: false })
      .then((box) => box.start())
      .catch(() => undefined)
    await remote.started(visitor as string)
  }
  if (seen.copyExtendS && copy === seen.copy)
    ctx.waitUntil(
      client(env)
        .sandbox(copy.sandbox, { wake: false })
        .then((box) => box.setTtl(seen.copyExtendS))
        .catch(() => undefined),
    )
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
  shared: (bar?: Bar) => Promise<Response>,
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
  shared: (bar?: Bar) => Promise<Response>,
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
    const version = state?.versions.find((each) => each.n === moment?.n)
    if (!moment || !version) return shared()
    const fresh = visitor ?? newVisitor()
    const cookie = visitor ? undefined : visitorCookie(fresh, limits.keepS)
    if (state?.copies?.[fresh]) await release(visit, hb, fresh)
    const claim = await remote.claim(fresh, -1)
    if (claim.kind !== 'make') return redirect('/', cookie)
    const inUse = await running(hb)
    const choice = choose({
      running: inUse,
      admitted: inUse < limits.copies && (await admitted(visit)),
      cap: limits.copies,
      pool: [],
      n: moment.n,
      copyable: Boolean(version.run),
    })
    if (choice.kind === 'shared') {
      await remote.made(fresh, undefined, limits)
      return withBar(
        await shared(),
        { kind: 'shared', reason: choice.reason, cap: limits.copies },
        cookie,
      )
    }
    try {
      const copy = await make(
        hb,
        visit,
        version,
        moment.snapshot,
        undefined,
        id,
      )
      await remote.made(fresh, copy, limits)
    } catch {
      await remote.made(fresh, undefined, limits)
      return withBar(
        await shared(),
        { kind: 'shared', reason: 'full', cap: limits.copies },
        cookie,
      )
    }
    return redirect('/', cookie)
  }
  return new Response(null, { status: StatusCodes.NOT_FOUND })
}
