// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A `git push` to `/<name>`: Artifacts keeps the repository and speaks Git;
 * this Worker passes the push through to it with a short-lived token, then
 * reads the commit that arrived, builds its preview in Hermitbox, and tells
 * the pusher how it went as `remote:` lines, ending with the preview's
 * address. A remote's first push waits for one click on a confirm link.
 *
 * It is not for clones (a remote here takes pushes only) or for serving
 * previews (`worker.ts`).
 */
import { StatusCodes } from 'http-status-codes'
import { HOUR_S, MINUTE_S, SECOND_MS } from '../../../control/src/durations.ts'
import { sandboxFetch } from './backend.ts'
import { refill } from './copies.ts'
import type { Env } from './env.ts'
import { inferPushed, type Plan } from './infer.ts'
import type { Limits } from './limits.ts'
import { previewUrl } from './names.ts'
import {
  concat,
  FLUSH,
  pkt,
  progress,
  pushedBranch,
  readAnswer,
  readUpdates,
  refusal,
} from './pkt.ts'
import {
  allowedHosts,
  firstPreview,
  LIVE_STATES,
  nextPreview,
  PREVIEW_LABEL,
  seconds,
  snapshotOf,
  stillHere,
  ticking,
} from './preview.ts'
import { client, removeSandbox } from './remote.ts'

/** Git's media types for receive-pack (gitprotocol-http(5)). */
const ADVERTISEMENT = 'application/x-git-receive-pack-advertisement'
const REQUEST = 'application/x-git-receive-pack-request'
const RESULT = 'application/x-git-receive-pack-result'

/** How long a push token for Artifacts lives: one push, with room to spare. */
const TOKEN_S = 15 * MINUTE_S
/** How often a waiting first push says it still waits. */
const TICK_MS = 10 * SECOND_MS
/** The most files and folders a preview is made from: each is one read of
 * Artifacts. */
const MAX_FILES = 1000

export type Push = {
  name: string
  env: Env
  limits: Limits
  address: string
  /** The scheme and host pushes came to, and previews are named under. */
  protocol: string
  base: string
  /** Whether the pusher sent our own check key. */
  checked: boolean
  ctx: ExecutionContext
}

function remote(push: Push) {
  return push.env.REMOTE.get(push.env.REMOTE.idFromName(push.name))
}

/** The Artifacts repository of a remote, made on its first push. */
async function repository(env: Env, name: string) {
  try {
    return await env.ARTIFACTS.get(name)
  } catch (error) {
    if ((error as ArtifactsError).code !== 'NOT_FOUND') throw error
    try {
      await env.ARTIFACTS.create(name, { setDefaultBranch: 'main' })
    } catch (raced) {
      if ((raced as ArtifactsError).code !== 'ALREADY_EXISTS') throw raced
    }
    return env.ARTIFACTS.get(name)
  }
}

/** Artifacts' Git address for `name` and a token to push with. */
async function upstream(env: Env, name: string) {
  using repo = await repository(env, name)
  const [info, token] = await Promise.all([
    repo.info(),
    repo.createToken('write', TOKEN_S),
  ])
  return {
    url: info.remote.replace(/\/$/, ''),
    headers: { authorization: `Bearer ${token.plaintext}` },
  }
}

const text = (body: string, status: number) =>
  new Response(`${body}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })

/** The receive-pack capabilities this remote offers: ones Git's own
 * receive-pack has long offered and Artifacts advertises too
 * (gitprotocol-capabilities(5)). */
const CAPABILITIES =
  'report-status delete-refs side-band-64k ofs-delta object-format=sha1'

/** The first line of a ref advertisement when there are no refs
 * (gitprotocol-pack(5)). */
const NO_REFS = 'capabilities^{}'
/** The object ID of nothing, in SHA-1's 40 digits. */
const ZERO = '0'.repeat(40)

/** An advertisement in smart HTTP's form: the service line, a flush, the
 * refs with the capabilities on the first, and a flush. */
function advertisement(
  service: string,
  refs: [string, string][],
  capabilities?: string,
) {
  const lines =
    refs.length || !capabilities ? refs : [[NO_REFS, ZERO] as [string, string]]
  return concat([
    pkt(`# service=${service}\n`),
    FLUSH,
    ...lines.map(([ref, id], at) =>
      pkt(
        `${id} ${ref}${at === 0 && capabilities ? `\0${capabilities}` : ''}\n`,
      ),
    ),
    FLUSH,
  ])
}

/** `GET /<name>/info/refs?service=git-receive-pack`: the refs this remote
 * holds, from its own record. Answering here, and not asking Artifacts,
 * keeps a request that pushes nothing from making or reading a repository. */
export async function advertise(push: Push) {
  const refs = Object.entries((await remote(push).state())?.refs ?? {}).sort()
  return new Response(advertisement('git-receive-pack', refs, CAPABILITIES), {
    headers: { 'content-type': ADVERTISEMENT, 'cache-control': 'no-cache' },
  })
}

/** `GET /<name>/info/refs?service=git-upload-pack`: a remote takes pushes
 * and serves none, so it lists nothing to fetch. Git asks before a push when
 * `push.negotiate` is set, and goes on with the push. */
export function upload(request: Request) {
  if (request.method !== 'GET')
    return text('This remote takes pushes only.', StatusCodes.FORBIDDEN)
  return new Response(advertisement('git-upload-pack', []), {
    headers: {
      'content-type': 'application/x-git-upload-pack-advertisement',
      'cache-control': 'no-cache',
    },
  })
}

/** Reads a request body, refusing one past `most` bytes. */
async function readBody(request: Request, most: number) {
  const reader = request.body?.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const next = await reader?.read()
    if (!next || next.done) break
    size += next.value.length
    parts.push(next.value)
    if (size > most) {
      await reader?.cancel()
      return { body: concat(parts), whole: false }
    }
  }
  const body = concat(parts)
  if (request.headers.get('content-encoding') === 'gzip')
    return {
      body: new Uint8Array(
        await new Response(
          new Blob([body])
            .stream()
            .pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer(),
      ),
      whole: true,
    }
  return { body, whole: true }
}

const mebibytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${Math.floor(bytes / 1024 / 1024)} MiB`
    : `${Math.ceil(bytes / 1024)} KiB`

/** `POST /<name>/git-receive-pack`: the push itself. */
export async function receive(push: Push, request: Request) {
  if (request.headers.get('content-type') !== REQUEST)
    return text(
      'Expected a receive-pack request',
      StatusCodes.UNSUPPORTED_MEDIA_TYPE,
    )
  const { body, whole } = await readBody(request, push.limits.pushBytes)
  const { updates, capabilities } = readUpdates(body)
  const channel = new TransformStream<Uint8Array, Uint8Array>()
  const writer = channel.writable.getWriter()
  const sideband =
    capabilities.has('side-band-64k') || capabilities.has('side-band')
  const say = (line: string) =>
    sideband ? writer.write(progress(line)).catch(() => undefined) : undefined
  const work = (async () => {
    try {
      if (!whole) {
        // Read far enough to know the branch, so Git shows the reason
        // beside it rather than an HTTP status.
        const reason = `a push here is at most ${mebibytes(push.limits.pushBytes)}`
        say(reason)
        await writer.write(refusal(updates, reason, sideband))
        return
      }
      for (const frame of await pushed(push, body, updates, sideband, say))
        await writer.write(frame)
    } catch (error) {
      say(`error: ${error instanceof Error ? error.message : String(error)}`)
      say('The commit is kept here, so a new commit tries again:')
      say('  git commit --allow-empty -m again && git push')
      await writer
        .write(refusal(updates, 'the preview failed', sideband))
        .catch(() => undefined)
    } finally {
      await writer.write(FLUSH).catch(() => undefined)
      await writer.close().catch(() => undefined)
    }
  })()
  push.ctx.waitUntil(work)
  return new Response(channel.readable, {
    headers: { 'content-type': RESULT, 'cache-control': 'no-cache' },
  })
}

/** Everything after the request is read: the answer's frames, in order. */
async function pushed(
  push: Push,
  body: Uint8Array,
  updates: ReturnType<typeof readUpdates>['updates'],
  sideband: boolean,
  say: (line: string) => void,
): Promise<Uint8Array[]> {
  const started = Date.now()
  const branch = pushedBranch(updates)
  const refuse = (reason: string) => {
    say(reason)
    return [refusal(updates, reason, sideband)]
  }
  // Only a branch makes a preview; nothing else is kept here.
  if (!branch) return refuse('push a branch here; it makes a preview of it')

  const admitted = await push.env.GATE.get(
    push.env.GATE.idFromName('gate'),
  ).admit(push.address, push.limits)
  if (!admitted.ok) return refuse(admitted.reason)
  const hb = client(push.env)
  const here = remote(push)
  const state = await here.open(push.name, push.limits)
  // Stopped previews keep only their files, so only running ones count.
  const live = (await hb.sandboxes({ labels: PREVIEW_LABEL })).filter((each) =>
    LIVE_STATES.has(each.state),
  )
  // The oldest version, which this push's version replaces, frees a place
  // only if its preview is running.
  const oldest =
    state.versions.length >= push.limits.versions
      ? state.versions[0]?.sandbox
      : undefined
  const freed = live.some((each) => each.id === oldest) ? 1 : 0
  if (live.length - freed >= push.limits.live)
    return refuse(
      `all ${push.limits.live} previews are in use; try again in a while`,
    )
  if (!(await here.lock()))
    return refuse(
      'a push to this remote is still building; try again when it is done',
    )
  try {
    if (!state.confirmed && !(await confirmed(push, say)))
      return refuse(
        'nobody opened the link in time; push again to get a new one',
      )

    const { url, headers } = await upstream(push.env, push.name)
    const stored = await fetch(`${url}/git-receive-pack`, {
      method: 'POST',
      headers: { ...headers, 'content-type': REQUEST },
      body: new Blob([body as Uint8Array<ArrayBuffer>]),
    })
    const answer = readAnswer(new Uint8Array(await stored.arrayBuffer()))
    await here.moved(updates, answer.report)
    if (!answer.unpacked || answer.refused.length) return answer.frames

    say('')
    const files = await ticking(
      say,
      'reading',
      readCommit(push.env, push.name, branch.new),
    )
    let plan: Plan
    try {
      plan = await inferPushed(files)
    } catch (error) {
      say(
        `Hermitbox can't tell how to run this repository: ${(error as Error).message}`,
      )
      say(
        'The push is kept. Add a package.json, a wrangler.toml, a requirements.txt or a go.mod and push again.',
      )
      return answer.frames
    }
    say(`hermitbox: a ${plan.stack} app on port ${plan.port}`)
    const build = branch.new
    const previous = (await here.state())?.versions.at(-1)
    const last =
      previous && (await stillHere(hb, previous.sandbox)) ? previous : undefined
    if (previous && !last)
      say('the last preview is gone from this host; making a fresh one')
    const allowed = allowedHosts(push.env)
    // The place this push's preview runs in, taken at the gate like a
    // stopped preview's restart, so the two can't take the same one. The
    // version this push replaces gives its place back.
    const gate = push.env.GATE.get(push.env.GATE.idFromName('gate'))
    const running = (await hb.sandboxes({ labels: PREVIEW_LABEL }))
      .filter((each) => LIVE_STATES.has(each.state))
      .map((each) => each.id)
    const token = await gate.placePreview(running, push.limits, oldest)
    if (!token) {
      say(
        `all ${push.limits.live} previews are running right now, so this push made none; it is kept, push again in a few minutes`,
      )
      return answer.frames
    }
    const made = await (last
      ? nextPreview(
          hb,
          push.name,
          build,
          last.sandbox,
          plan,
          files,
          push.limits,
          allowed,
          say,
          // The place now belongs to this sandbox, which Hermitbox lists
          // as running while it installs.
          (sandbox) => gate.placed(token, sandbox),
          sandboxFetch(push.env),
        )
      : firstPreview(
          hb,
          push.name,
          build,
          plan,
          files,
          push.limits,
          allowed,
          say,
          // The place now belongs to this sandbox, which Hermitbox lists
          // as running while it installs.
          (sandbox) => gate.placed(token, sandbox),
          sandboxFetch(push.env),
        )
    ).catch(async (error) => {
      await gate.placed(token)
      throw error
    })
    const total = Date.now() - started
    const { n, dropped } = await here.add(
      {
        sandbox: made.sandbox,
        origin: made.origin,
        commit: branch.new,
        stack: plan.stack,
        ms: total,
        at: Date.now(),
      },
      push.limits,
    )
    for (const old of dropped) await removeSandbox(hb, old.sandbox)
    // What each visitor's own copy is forked from. A snapshot restarts the
    // preview, so it is taken now, before anyone has the link.
    const copyable = await ticking(
      say,
      'saving a copy for visitors',
      snapshotOf(hb, made.sandbox).then(async (snapshot) => {
        const version = { port: plan.port, environment: plan.environment }
        for (const stale of await here.copyable(n, snapshot, version))
          await removeSandbox(hb, stale.sandbox)
        return true
      }),
    ).catch(() => false)
    if (copyable) {
      const newest = (await here.state())?.versions.at(-1)
      if (newest)
        push.ctx.waitUntil(
          refill(push.env, push.name, newest, push.limits, allowed).catch(
            () => undefined,
          ),
        )
    }
    const hours = Math.round(push.limits.keepS / HOUR_S)
    say('')
    say(
      `preview  ${previewUrl(push.protocol, push.base, push.name, n)}   ready in ${seconds(total)}`,
    )
    say(`newest   ${previewUrl(push.protocol, push.base, push.name)}`)
    say(
      copyable
        ? 'Everyone who opens it gets their own copy, data included.'
        : 'It stops after a few minutes without a visit and starts again on the next one.',
    )
    say(`It ends ${hours} h after the last visit.`)
    say('')
    return answer.frames
  } finally {
    await here.unlock()
  }
}

/** A remote's first push: waits until a person opens its confirm link and
 * passes Turnstile, or our own check key came with the push. */
async function confirmed(push: Push, say: (line: string) => void) {
  const here = remote(push)
  const code = await here.ask()
  if (!code) return true
  if (push.checked) return here.confirm(code, push.limits)
  say('')
  say('One click so we know you are a person (once for this remote):')
  say(`  ${push.protocol}//${push.base}/confirm/${push.name}/${code}`)
  say('This push waits for it.')
  const until = Date.now() + push.limits.confirmS * SECOND_MS
  let told = Date.now()
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, SECOND_MS))
    if ((await here.state())?.confirmed) {
      say('Thanks.')
      return true
    }
    if (Date.now() - told > TICK_MS) {
      say('  still waiting for the click')
      told = Date.now()
    }
  }
  return false
}

/** Tree entries a checkout never writes. */
const UNSAFE = new Set(['', '.', '..', '.git'])

/** The files of `commit`, read from Artifacts: regular and executable files,
 * not links or submodules. */
async function readCommit(env: Env, name: string, commit: string) {
  using repo = await env.ARTIFACTS.get(name)
  const head = await repo.readCommit(commit)
  if (!head) throw new Error(`Artifacts has no commit ${commit}`)
  const blobs: [string, string][] = []
  let read = 0
  const walk = async (tree: string, prefix: string) => {
    for (const entry of (await repo.readTree(tree)) ?? []) {
      // Names Git itself refuses to check out (git fsck's checks).
      if (UNSAFE.has(entry.name) || entry.name.includes('/')) continue
      const path = `${prefix}${entry.name}`
      if (entry.type === 'tree') await walk(entry.hash, `${path}/`)
      else if (entry.type === 'blob' || entry.type === 'exec')
        blobs.push([path, entry.hash])
      if (++read > MAX_FILES)
        throw new Error(`A preview is made from at most ${MAX_FILES} files`)
    }
  }
  await walk(head.treeHash, '')
  const files = new Map<string, Uint8Array>()
  // A handful at a time: each is one read of the repository.
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (let next = blobs.shift(); next; next = blobs.shift()) {
        const blob = await repo.readBlob(next[1])
        if (blob) files.set(next[0], new Uint8Array(await blob.arrayBuffer()))
      }
    }),
  )
  return files
}
