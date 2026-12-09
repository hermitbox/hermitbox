// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Each visitor's own copy of a preview. A browser that opens a preview link
 * gets the shared preview at once, with a person check (Turnstile, shown
 * only when Cloudflare asks) that then asks for a sandbox of its own, forked
 * from the version's snapshot (or started from the pool made ahead of it),
 * with the app's data as the push left it, and opens it. A request with no
 * JavaScript, such as a link previewer's, never gets a copy.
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
import { MINUTE_S, SECOND_MS } from '../../../control/src/durations.ts'
import type { Env } from './env.ts'
import { deletedAfter, type Limits } from './limits.ts'
import {
  COPY_LABEL,
  copyFrom,
  HOLD_LABEL,
  LIVE_STATES,
  originOf,
  type Run,
} from './preview.ts'
import { forward } from './proxy.ts'
import { client, removeSandbox, type Version } from './remote.ts'
import { verifyTurnstile } from './turnstile.ts'
import {
  type Bar,
  barHtml,
  barText,
  CHECK_PATH,
  COPY_PATH,
  type Copy,
  checkPage,
  choose,
  FRAMED_BY_SELF,
  fromPage,
  isNavigation,
  MOMENT_PATH,
  momentCookie,
  momentPage,
  newVisitor,
  type Pooled,
  RESERVED,
  readMoment,
  readVisitor,
  type Shared,
  START_OVER_PATH,
  serves,
  visitorCookie,
} from './visitor.ts'

/** How long a moment's link waits for its page to ask for the copy. */
const MOMENT_COOKIE_S = 10 * MINUTE_S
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

/** Copies running now, every remote together: their ids, and the gate's
 * tokens they carry for the places they were made in. */
export async function running(hb: Hermitbox) {
  const live = (await hb.sandboxes({ labels: COPY_LABEL })).filter((each) =>
    LIVE_STATES.has(each.state),
  )
  return {
    ids: live.map((each) => each.id),
    heldBy: live.flatMap((each) => each.labels[HOLD_LABEL] ?? []),
  }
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
  const { ids, heldBy } = await running(hb)
  return gateOf(visit.env).place(
    fresh && !visit.checked ? visit.address : undefined,
    ids,
    visit.limits,
    heldBy,
  )
}

/** Tells the gate what a place went to: the copy's sandbox, held until
 * Hermitbox lists it running, or nothing when making it failed. */
function placed(visit: Visit, token: string | undefined, sandbox?: string) {
  if (token)
    visit.ctx.waitUntil(
      gateOf(visit.env)
        .placed(token, sandbox)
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

/** Makes a copy and starts it in the place `token` holds: a pooled one,
 * or a fork of `source`. The gate knows the copy before Hermitbox lists it
 * running, by its id or by the token on its labels, so it is never counted
 * twice. */
async function make(
  hb: Hermitbox,
  visit: Visit,
  source: Source,
  pooled: Pooled | undefined,
  token: string | undefined,
): Promise<Copy> {
  const now = Date.now()
  if (pooled) {
    const box = await hb.sandbox(pooled.sandbox, { wake: false })
    // Its lifetime ran from when it was pooled; the visitor's runs from now.
    await box.setTtl(visit.limits.keepS)
    if (token) await gateOf(visit.env).placed(token, pooled.sandbox)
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
    token,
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
export function withBar(answer: Response, bar: Bar, cookie?: string) {
  const reply = new Response(answer.body, answer)
  if (cookie) reply.headers.append('set-cookie', cookie)
  // The copy's own answers must not be shared between visitors by a cache.
  reply.headers.set('cache-control', 'private, no-store')
  if (!(reply.headers.get('content-type') ?? '').includes('text/html'))
    return reply
  reply.headers.append('content-security-policy', FRAMED_BY_SELF)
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

const redirect = (to: string, ...cookies: (string | undefined)[]) => {
  const headers = new Headers({ location: to })
  for (const cookie of cookies) if (cookie) headers.append('set-cookie', cookie)
  return new Response(null, { status: StatusCodes.SEE_OTHER, headers })
}

/**
 * A visit to a preview host, answered by the visitor's own copy where they
 * have one or can get one. `shared` answers with the version's shared
 * preview.
 */
export async function visitCopy(
  visit: Visit,
  shared: () => Promise<Response>,
): Promise<Response> {
  const { request, env, ctx, limits } = visit
  const url = new URL(request.url)
  let visitor = await readVisitor(request, env.TURNSTILE_SECRET)
  if (url.pathname.startsWith(RESERVED)) return reserved(visit, visitor, url)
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
  // A moment's link left its id for this page to ask for a copy of it;
  // until that copy is made, the page and all it loads come from the
  // shared preview.
  const moment = await readMoment(request, env.TURNSTILE_SECRET)
  const copy =
    serves(seen.copy, visit.wanted) && !(moment && seen.copy?.moment !== moment)
      ? seen.copy
      : undefined
  // A visitor who keeps using their copy keeps their cookie as long.
  let cookie =
    copy && visitor && seen.copyExtendS
      ? await visitorCookie(
          visitor,
          limits.keepS,
          url.host,
          env.TURNSTILE_SECRET,
        )
      : undefined
  const ends = deletedAfter(limits, 'your last visit')
  const others = () =>
    Object.keys(state.copies ?? {}).filter((each) => each !== visitor).length
  if (!copy) {
    if (!isNavigation(request)) return shared()
    if (!visitor) {
      visitor = newVisitor()
      cookie = await visitorCookie(
        visitor,
        limits.keepS,
        url.host,
        env.TURNSTILE_SECRET,
      )
    }
    // The shared preview at once; the page's person check then asks for
    // the visitor's own copy (`COPY_PATH`) and opens it.
    return withBar(
      await shared(),
      moment || (version.snapshot && version.run)
        ? { kind: 'pending', siteKey: env.TURNSTILE_SITE_KEY, moment }
        : { kind: 'shared', reason: 'none', cap: limits.copies },
      cookie,
    )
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
    if (given.token)
      await gateOf(env)
        .placed(given.token, copy.sandbox)
        .catch(() => undefined)
    await hb
      .sandbox(copy.sandbox, { wake: false })
      .then((box) => box.start())
      .catch(() => undefined)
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
    { kind: 'own', others: others(), ends, moment: Boolean(copy.moment) },
    cookie,
  )
}

/** What asking for a copy came to: made (or already there), or the
 * shared preview and why. */
type Outcome = { ok: true } | { ok: false; reason: Shared }

/** Makes a visitor's copy from `source`: a pooled one when the source is a
 * version's and the pool has one, else a fork. A copy the visitor already
 * has is replaced only once the new one is made. */
async function makeCopy(
  visit: Visit,
  visitor: string,
  source: Source,
  version: Version | undefined,
  replacing: boolean,
): Promise<Outcome> {
  const { env, ctx, limits } = visit
  const remote = remoteOf(env, visit.name)
  const hb = client(env)
  const claim = await remote.claim(
    visitor,
    source.moment ? -1 : source.n,
    replacing,
  )
  if (claim.kind === 'have') return { ok: true }
  if (claim.kind === 'wait') {
    // Another request of this visitor is making it.
    const until = Date.now() + MAKE_WAIT_MS
    while (Date.now() < until) {
      await scheduler.wait(MAKE_POLL_MS)
      const made = (await remote.state())?.copies?.[visitor]
      // The copy asked for, not one the visitor had before.
      if (
        made &&
        (source.moment
          ? made.moment === source.moment
          : made.n === source.n && !made.moment)
      )
        return { ok: true }
    }
    return { ok: false, reason: 'full' }
  }
  const given = await place(visit, hb, true)
  const choice = choose({
    place: given.place,
    pool: claim.pooled ? [claim.pooled] : [],
    n: source.n,
    copyable: true,
  })
  if (choice.kind === 'shared') {
    await remote.made(visitor, undefined, limits)
    if (claim.pooled && !(await remote.pooled(claim.pooled)))
      ctx.waitUntil(removeSandbox(hb, claim.pooled.sandbox))
    return { ok: false, reason: choice.reason }
  }
  let copy: Copy
  try {
    copy = await make(
      hb,
      visit,
      source,
      choice.kind === 'pool' ? choice.pooled : undefined,
      given.token,
    )
  } catch {
    placed(visit, given.token)
    await remote.made(visitor, undefined, limits)
    return { ok: false, reason: 'full' }
  }
  placed(visit, given.token, copy.sandbox)
  if (replacing) await release(visit, hb, visitor)
  await remote.made(visitor, copy, limits)
  if (choice.kind === 'pool' && version)
    ctx.waitUntil(
      refill(env, visit.name, version, limits, visit.allowed).catch(
        () => undefined,
      ),
    )
  return { ok: true }
}

/** Asks for the visitor's copy, after the page's person check: of the
 * host's version, or of the moment the page names. */
async function askForCopy(visit: Visit, visitor: string | undefined) {
  const { request, env, limits } = visit
  const answer = (body: object, status: number = StatusCodes.OK) =>
    Response.json(body, {
      status,
      headers: { 'cache-control': 'private, no-store' },
    })
  const body = (await request.json().catch(() => ({}))) as {
    token?: string
    moment?: string
  }
  if (!visitor)
    return answer(
      {
        ok: false,
        text: 'Your browser keeps no cookies here, so this is the shared preview.',
      },
      StatusCodes.BAD_REQUEST,
    )
  if (
    !visit.checked &&
    !(await verifyTurnstile(env.TURNSTILE_SECRET, body.token, visit.address))
  )
    return answer(
      {
        ok: false,
        text: 'The person check failed, so this is the shared preview.',
      },
      StatusCodes.FORBIDDEN,
    )
  const remote = remoteOf(env, visit.name)
  const seen = await remote.visit(visit.wanted, limits, visitor)
  let source: Source | undefined
  let version: Version | undefined
  if (body.moment) {
    const moment = await remote.moment(body.moment)
    if (moment) source = { ...moment, moment: body.moment }
  } else if (seen?.version?.snapshot && seen.version.run) {
    if (serves(seen.copy, visit.wanted)) return answer({ ok: true })
    version = seen.version
    source = {
      snapshot: seen.version.snapshot,
      n: seen.version.n,
      commit: seen.version.commit,
      run: seen.version.run,
    }
  }
  if (!source)
    return answer({
      ok: false,
      text: barText({ kind: 'shared', reason: 'none', cap: limits.copies }),
    })
  const outcome = await makeCopy(
    visit,
    visitor,
    source,
    version,
    Boolean(seen?.copy),
  )
  if (outcome.ok && body.moment) {
    const reply = answer({ ok: true, to: '/' })
    reply.headers.append(
      'set-cookie',
      await momentCookie(
        body.moment,
        0,
        new URL(request.url).host,
        env.TURNSTILE_SECRET,
      ),
    )
    return reply
  }
  return outcome.ok
    ? answer({ ok: true })
    : answer({
        ok: false,
        text: barText({
          kind: 'shared',
          reason: outcome.reason,
          cap: limits.copies,
        }),
      })
}

/** The Worker's own paths under a preview host: the bar's two buttons and
 * a moment's link. */
async function reserved(visit: Visit, visitor: string | undefined, url: URL) {
  const { request, env, ctx, limits } = visit
  // The bar's buttons and the check change the visitor's copy, so they come
  // from this host's own pages, never from another preview's; our own checks
  // carry the check key instead.
  if (request.method === 'POST' && !visit.checked && !fromPage(request))
    return new Response("Only this preview's own page can do that.\n", {
      status: StatusCodes.FORBIDDEN,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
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
        'content-security-policy': FRAMED_BY_SELF,
        'x-frame-options': 'SAMEORIGIN',
      },
    })
  }
  const id = url.pathname.slice(MOMENT_PATH.length + 1)
  if (url.pathname.startsWith(`${MOMENT_PATH}/`) && request.method === 'GET') {
    if (!(await remote.moment(id))) return redirect('/')
    const fresh = visitor ?? newVisitor()
    // The app opens at its own root, where the page asks for a copy of the
    // moment the cookie names.
    return redirect(
      '/',
      visitor
        ? undefined
        : await visitorCookie(
            fresh,
            limits.keepS,
            url.host,
            env.TURNSTILE_SECRET,
          ),
      await momentCookie(id, MOMENT_COOKIE_S, url.host, env.TURNSTILE_SECRET),
    )
  }
  if (url.pathname === CHECK_PATH && request.method === 'GET') {
    const asked = url.searchParams.get('moment') ?? undefined
    return new Response(
      checkPage(
        env.TURNSTILE_SITE_KEY,
        asked && /^[0-9a-f]{16}$/.test(asked) ? asked : undefined,
      ),
      {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'private, no-store',
          // The bar frames it from the page it is on.
          'content-security-policy': FRAMED_BY_SELF,
          'x-frame-options': 'SAMEORIGIN',
        },
      },
    )
  }
  if (url.pathname === COPY_PATH && request.method === 'POST')
    return askForCopy(visit, visitor)
  return new Response(null, { status: StatusCodes.NOT_FOUND })
}
