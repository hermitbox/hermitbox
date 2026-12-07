// SPDX-License-Identifier: Apache-2.0
/**
 * One visitor's session, as a Durable Object: it holds the ids of the visitor's sandboxes (the
 * original and its fork), carries their terminals between the page and the sandboxes' agents,
 * runs the buttons (sleep, wake, snapshot, fork, delete) and reports each one's time. An alarm
 * deletes everything the session made when its lifetime ends. The Hermitbox key is the Worker's
 * secret and stays here; the page only ever sees sandbox ids, states and times.
 *
 * Admission (Turnstile, the global cap and the per-address limit) is decided before a sandbox is
 * made, by `worker.ts` and `capacity.ts`.
 */

import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import { entrypoint, environment } from './command.ts'
import { type PlayFrame, readPageFrame, toAgent } from './frames.ts'
import {
  HermitboxApi,
  HermitboxFailure,
  imageRequest,
  type MakeRequest,
  type SandboxView,
} from './hermitbox.ts'
import { type Limits, readLimits, SECOND_MS } from './limits.ts'
import {
  type Env,
  type ObjectState,
  type ServerSocket,
  socketPair,
  upgraded,
} from './runtime.ts'

/** What Hermitbox says it made: the tier, the engine under it and the guarantees it gives. */
export type About = {
  isolation: SandboxView['isolation']
  engine: string | null
  rootless: boolean | null
  guarantees: string[]
  /** The node it runs on, and the units it reserved there. */
  node: string | null
  units: number | null
}

export function describe(view: SandboxView): About {
  return {
    isolation: view.isolation,
    engine: view.backend?.engine ?? null,
    rootless: view.backend?.rootless ?? null,
    guarantees: Object.entries(view.guarantees ?? {})
      .filter(([, given]) => given)
      .map(([name]) => name),
    node: view.node ?? null,
    units: view.units ?? null,
  }
}

/** The isolation tiers a visitor may ask a fork for; the host gives each or refuses it by name. */
export const ISOLATIONS = [
  'container',
  'process',
  'wasm',
  'vm',
  'gvisor',
] as const

/** VM CPUs are whole: the vm tier takes CPU in multiples of the SDK's `vmCpuMillis`, so a fork
 * onto it asks for the playground's share rounded up to one. */
const VCPU_MILLIS = SDK_DEFAULTS.vmCpuMillis

export function wholeCpus(resources: MakeRequest['resources']) {
  if (!resources) return resources
  const millis = resources.cpuMillis ?? VCPU_MILLIS
  return {
    ...resources,
    cpuMillis: Math.max(1, Math.ceil(millis / VCPU_MILLIS)) * VCPU_MILLIS,
  }
}

/** A tier the visitor named, or `undefined` for none; a name that isn't a tier is refused. */
export function readIsolation(value: unknown): About['isolation'] | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (ISOLATIONS.includes(value as (typeof ISOLATIONS)[number]))
    return value as About['isolation']
  throw new HermitboxFailure(
    StatusCodes.BAD_REQUEST,
    'unknown_isolation',
    `No isolation tier called ${String(value).slice(0, 40)}: try ${ISOLATIONS.join(', ')}`,
  )
}

type Box = {
  id: string
  lease: string
  state: SandboxView['state']
  forkOf?: string
  snapshots: string[]
  about?: About
}

type Saved = { address: string; expiresAt: number; boxes: Box[] }

type Terminal = {
  page: ServerSocket
  agent?: WebSocket
  opening?: Promise<void>
  /** The page's last size, sent to each agent socket as it opens. */
  size?: string
}

const SAVED = 'session'

/** What the page sees of a session: ids, states and the expiry, never a key or a token. */
type SessionView = {
  expiresAt: number | null
  boxes: {
    id: string
    state: Box['state']
    forkOf: string | null
    about: About | null
  }[]
}

export class PlaySession {
  readonly #api: HermitboxApi
  readonly #limits: Limits
  readonly #terminals = new Map<string, Terminal>()
  #saved?: Saved
  #starting?: Promise<SessionView & { ms: number }>
  constructor(
    private state: ObjectState,
    private env: Env,
  ) {
    this.#api = new HermitboxApi({
      url: env.HERMITBOX_API_URL,
      key: env.HERMITBOX_API_KEY,
    })
    this.#limits = readLimits(env)
    state.blockConcurrencyWhile(async () => {
      this.#saved = await state.storage.get<Saved>(SAVED)
    })
  }

  async #save(saved: Saved) {
    this.#saved = saved
    await this.state.storage.put(SAVED, saved)
  }

  #view(): SessionView {
    const saved = this.#saved
    return {
      expiresAt: saved?.expiresAt ?? null,
      boxes: (saved?.boxes ?? []).map(({ id, state, forkOf, about }) => ({
        id,
        state,
        forkOf: forkOf ?? null,
        about: about ?? null,
      })),
    }
  }

  #box(id: unknown) {
    const box = this.#saved?.boxes.find((held) => held.id === id)
    if (!box)
      throw new HermitboxFailure(
        StatusCodes.NOT_FOUND,
        'not_found',
        'No such sandbox in this session',
      )
    return box
  }

  #spec(): MakeRequest {
    const expiresAt = this.#saved?.expiresAt ?? Date.now()
    const ttl = Math.max(Math.ceil((expiresAt - Date.now()) / SECOND_MS), 1)
    return {
      network: 'none',
      ttl,
      resources: {
        cpuMillis: this.#limits.cpuMillis,
        memoryMb: this.#limits.memoryMb,
        pidsLimit: this.#limits.pidsLimit,
      },
      require: ['memory-limit', 'cpu-limit', 'private-pids'],
      labels: { demo: 'play' },
    }
  }

  /** Asks `capacity.ts` for a lease; a refusal is thrown with its reason as the code. */
  async #admit(lease: string, session: string, fresh: boolean) {
    const capacity = this.env.CAPACITY.get(
      this.env.CAPACITY.idFromName('global'),
    )
    const response = await capacity.fetch(
      new Request('https://capacity/admit', {
        method: 'POST',
        body: JSON.stringify({
          lease,
          session,
          address: this.#saved?.address ?? '',
          fresh,
          expiresAt: this.#saved?.expiresAt ?? Date.now(),
        }),
      }),
    )
    if (!response.ok) {
      const { reason, ...wait } = (await response.json()) as {
        reason: string
        retryAfterS?: number
        capacity?: number
      }
      throw new HermitboxFailure(
        response.status,
        reason,
        reason,
        wait.retryAfterS === undefined ? undefined : wait,
      )
    }
  }

  async #release(lease: string) {
    const capacity = this.env.CAPACITY.get(
      this.env.CAPACITY.idFromName('global'),
    )
    await capacity.fetch(
      new Request('https://capacity/release', {
        method: 'POST',
        body: JSON.stringify({ lease }),
      }),
    )
  }

  /** Runs `work` under a fresh lease, admitted before anything else happens and released if
   * `work` fails, so a refusal changes nothing. */
  async #leased<T>(session: string, fresh: boolean, work: () => Promise<T>) {
    const lease = crypto.randomUUID()
    const asked = Date.now()
    await this.#admit(lease, session, fresh)
    const leaseMs = Date.now() - asked
    try {
      return { lease, leaseMs, ...(await work()) }
    } catch (error) {
      await this.#release(lease)
      throw error
    }
  }

  /** A session's first sandbox. Concurrent starts (two tabs) share the one being made. */
  start(session: string, address: string) {
    if (this.#saved?.boxes.length)
      return Promise.resolve({ ...this.#view(), ms: 0 })
    this.#starting ??= this.#start(session, address).finally(() => {
      this.#starting = undefined
    })
    return this.#starting
  }

  async #start(session: string, address: string) {
    const expiresAt = Date.now() + this.#limits.lifetimeS * SECOND_MS
    await this.#save({ address, expiresAt, boxes: [] })
    await this.state.storage.setAlarm(expiresAt)
    const made = await this.#leased(session, true, () =>
      this.#api.make({
        ...this.#spec(),
        ...imageRequest(this.env.PLAY_IMAGE as string | undefined),
      }),
    )
    await this.#save({
      address,
      expiresAt,
      boxes: [
        {
          id: made.value.id,
          lease: made.lease,
          state: made.value.state,
          snapshots: [],
          about: describe(made.value),
        },
      ],
    })
    // Until the page attaches a terminal, the session counts as abandoned: a tab closed while
    // the sandbox was being made gives the lease back soon, not at the end of the lifetime.
    await this.#letGo()
    return {
      ...this.#view(),
      ms: made.ms,
      leaseMs: made.leaseMs,
      image: imageRequest(this.env.PLAY_IMAGE as string | undefined).image,
    }
  }

  async sleep(id: string) {
    const box = this.#box(id)
    const terminal = this.#terminals.get(id)
    terminal?.agent?.close()
    if (terminal) terminal.agent = undefined
    const slept = await this.#api.sleep(id)
    box.state = slept.value.sandbox.state
    await this.#save(this.#saved as Saved)
    this.#tell(id, { type: 'play', event: 'slept', ms: slept.ms })
    return { ...this.#view(), ms: slept.ms, tier: slept.value.tier ?? null }
  }

  async wake(id: string) {
    const box = this.#box(id)
    const woke = await this.#api.wake(id)
    box.state = woke.value.sandbox.state
    await this.#save(this.#saved as Saved)
    return { ...this.#view(), ms: woke.ms, tier: woke.value.tier ?? null }
  }

  async snapshot(id: string) {
    const box = this.#box(id)
    const taken = await this.#api.snapshot(id)
    box.snapshots.push(taken.value.id)
    await this.#save(this.#saved as Saved)
    // A snapshot of a running sandbox restarts it; its terminal opens again on the next key.
    this.#dropAgent(id)
    return {
      ...this.#view(),
      snapshot: taken.value.id,
      sizeBytes: taken.value.sizeBytes,
      ms: taken.ms,
    }
  }

  /** A snapshot, then a sandbox from it. The fork's lease is admitted first: a session or a
   * host at its cap refuses before the snapshot restarts the original. */
  async fork(session: string, id: string, isolation?: unknown) {
    const box = this.#box(id)
    const tier = readIsolation(isolation)
    const made = await this.#leased(session, false, async () => {
      const taken = await this.#api.snapshot(id)
      box.snapshots.push(taken.value.id)
      await this.#save(this.#saved as Saved)
      this.#dropAgent(id)
      // The fork gets the same command as its original, whatever the snapshot carries.
      const spec = this.#spec()
      const forked = await this.#api
        .fork(taken.value.id, {
          ...spec,
          ...(tier === 'vm' ? { resources: wholeCpus(spec.resources) } : {}),
          entrypoint: entrypoint(),
          env: environment(),
          ...(tier ? { isolation: tier } : {}),
        })
        .catch(async (error: unknown) => {
          // A refused fork leaves no snapshot behind.
          await this.#api
            .deleteSnapshot(id, taken.value.id)
            .catch(() => undefined)
          box.snapshots = box.snapshots.filter(
            (held) => held !== taken.value.id,
          )
          await this.#save(this.#saved as Saved)
          throw error
        })
      return { taken, forked }
    })
    ;(this.#saved as Saved).boxes.push({
      id: made.forked.value.id,
      lease: made.lease,
      state: made.forked.value.state,
      forkOf: id,
      snapshots: [],
      about: describe(made.forked.value),
    })
    await this.#save(this.#saved as Saved)
    return {
      ...this.#view(),
      fork: made.forked.value.id,
      snapshot: made.taken.value.id,
      snapshotMs: made.taken.ms,
      leaseMs: made.leaseMs,
      ms: made.forked.ms,
    }
  }

  async snapshots(id: string) {
    this.#box(id)
    const listed = await this.#api.snapshots(id)
    return { snapshots: listed.value, ms: listed.ms }
  }

  /** The sandbox's usage against its limits, and how long the session has left. */
  async stats(id: string) {
    this.#box(id)
    const read = await this.#api.metrics(id)
    return {
      ...read.value,
      expiresAt: this.#saved?.expiresAt ?? null,
      ms: read.ms,
    }
  }

  async delete(id: string) {
    const box = this.#box(id)
    const deleted = await this.#remove(box)
    const saved = this.#saved as Saved
    saved.boxes = saved.boxes.filter((held) => held.id !== id)
    await this.#save(saved)
    return { ...this.#view(), ms: deleted }
  }

  /** Deletes a sandbox and its snapshots, closes its terminal and releases its lease. A sandbox
   * already gone (its own `ttl` ran out) counts as deleted. */
  async #remove(box: Box) {
    const terminal = this.#terminals.get(box.id)
    this.#tell(box.id, { type: 'play', event: 'closed' })
    terminal?.agent?.close()
    terminal?.page.close()
    this.#terminals.delete(box.id)
    let ms = 0
    try {
      ms = (await this.#api.delete(box.id)).ms
    } catch (error) {
      if (
        !(error instanceof HermitboxFailure) ||
        error.status !== StatusCodes.NOT_FOUND
      )
        throw error
    }
    await this.#release(box.lease)
    return ms
  }

  /** A page holds the session: its sandboxes live to the end of the lifetime. */
  async #hold() {
    if (this.#saved) await this.state.storage.setAlarm(this.#saved.expiresAt)
  }

  /** No page is left: the session ends `abandonS` from now, or at its expiry if that is sooner. */
  async #letGo() {
    if (!this.#saved || this.#terminals.size > 0) return
    await this.state.storage.setAlarm(
      Math.min(
        this.#saved.expiresAt,
        Date.now() + this.#limits.abandonS * SECOND_MS,
      ),
    )
  }

  /** The session's end, at its expiry or once no page has held it for `abandonS`: every sandbox
   * goes, forks first, then every snapshot, and the session forgets itself. */
  async alarm() {
    const saved = this.#saved
    if (saved && this.#terminals.size > 0 && Date.now() < saved.expiresAt) {
      await this.#hold()
      return
    }
    if (saved) {
      const order = [...saved.boxes].sort(
        (a, b) => Number(Boolean(b.forkOf)) - Number(Boolean(a.forkOf)),
      )
      for (const box of order) await this.#remove(box).catch(() => undefined)
      // Then the snapshots, once nothing made from them is left; one already gone is fine.
      for (const box of order)
        for (const snapshot of box.snapshots)
          await this.#api
            .deleteSnapshot(box.id, snapshot)
            .catch(() => undefined)
    }
    this.#saved = undefined
    await this.state.storage.delete(SAVED)
  }

  #tell(id: string, frame: PlayFrame) {
    try {
      this.#terminals.get(id)?.page.send(JSON.stringify(frame))
    } catch {
      // The page has gone; nothing to tell.
    }
  }

  #dropAgent(id: string) {
    const terminal = this.#terminals.get(id)
    if (!terminal) return
    terminal.agent?.close()
    terminal.agent = undefined
  }

  /** The page's terminal socket. The agent's end opens on the first keystroke or an `open`
   * frame, waking the sandbox first when it sleeps, and that wake's time goes back to the page.
   * `open` sends the shell nothing, so its first prompt is the only one. `prompt` is an Enter
   * for an open shell; a shell a snapshot ended is opened again instead, and its own prompt is
   * the fresh one. A resize alone opens nothing, so loading the page never wakes a sleeping
   * sandbox. */
  terminal(id: string) {
    this.#box(id)
    const { client, server } = socketPair()
    server.accept()
    // One terminal per sandbox: an older page (another tab) is told it was replaced, so it
    // stops reconnecting instead of taking the terminal back.
    const previous = this.#terminals.get(id)
    if (previous) {
      this.#tell(id, { type: 'play', event: 'replaced' })
      previous.agent?.close()
      previous.page.close()
    }
    const terminal: Terminal = { page: server }
    this.#terminals.set(id, terminal)
    void this.#hold()
    const queued: string[] = []
    server.addEventListener('message', (event) => {
      const frame = readPageFrame(event.data)
      if (!frame) return
      if (frame.type === 'open') {
        if (!terminal.agent) this.#opening(id, terminal, queued)
        return
      }
      if (frame.type === 'prompt') {
        if (terminal.opening) return
        if (terminal.agent) {
          // Told first, so the page steps back onto the empty line the verb's output left
          // before the shell's newline arrives on the same socket.
          this.#tell(id, { type: 'play', event: 'enter' })
          terminal.agent.send(
            JSON.stringify(toAgent({ type: 'stdin', data: '\r' })),
          )
          return
        }
        const box = this.#saved?.boxes.find((held) => held.id === id)
        if (box?.state === 'running') this.#opening(id, terminal, queued)
        return
      }
      const text = JSON.stringify(toAgent(frame))
      if (frame.type === 'resize') {
        terminal.size = text
        if (terminal.agent && !terminal.opening) terminal.agent.send(text)
        return
      }
      if (terminal.agent && !terminal.opening) {
        terminal.agent.send(text)
        return
      }
      queued.push(text)
      this.#opening(id, terminal, queued)
    })
    server.addEventListener('close', () => {
      terminal.agent?.close()
      if (this.#terminals.get(id) === terminal) this.#terminals.delete(id)
      void this.#letGo()
    })
    return upgraded(client)
  }

  /** Opens the agent's end once, then sends what was typed while it opened. */
  #opening(id: string, terminal: Terminal, queued: string[]) {
    terminal.opening ??= this.#open(id, terminal)
      .then(() => {
        for (const waiting of queued.splice(0)) terminal.agent?.send(waiting)
      })
      .catch((error: unknown) =>
        this.#tell(id, {
          type: 'play',
          event: 'error',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      .finally(() => {
        terminal.opening = undefined
      })
  }

  async #open(id: string, terminal: Terminal) {
    const box = this.#box(id)
    const started = Date.now()
    const asleep = box.state !== 'running'
    let tier: string | undefined
    if (asleep) {
      this.#tell(id, { type: 'play', event: 'waking' })
      const woke = await this.#api.wake(id)
      box.state = woke.value.sandbox.state
      tier = woke.value.tier
      await this.#save(this.#saved as Saved)
    }
    const agent = await this.#api.terminal(id)
    terminal.agent = agent
    if (terminal.size) agent.send(terminal.size)
    agent.addEventListener('message', (event) => {
      try {
        terminal.page.send(String(event.data))
      } catch {
        agent.close()
      }
    })
    agent.addEventListener('close', () => {
      if (terminal.agent === agent) terminal.agent = undefined
    })
    if (asleep)
      this.#tell(id, {
        type: 'play',
        event: 'woke',
        ms: Date.now() - started,
        ...(tier ? { tier } : {}),
      })
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const session = request.headers.get('x-play-session') ?? ''
    try {
      if (url.pathname === '/terminal')
        return this.terminal(url.searchParams.get('box') ?? '')
      if (url.pathname === '/state') return Response.json(this.#view())
      const body = (await request.json().catch(() => ({}))) as {
        box?: string
        isolation?: unknown
      }
      const box = body.box ?? ''
      switch (url.pathname) {
        case '/start':
          return Response.json(
            await this.start(
              session,
              request.headers.get('x-play-address') ?? '',
            ),
          )
        case '/sleep':
          return Response.json(await this.sleep(box))
        case '/wake':
          return Response.json(await this.wake(box))
        case '/snapshot':
          return Response.json(await this.snapshot(box))
        case '/fork':
          return Response.json(await this.fork(session, box, body.isolation))
        case '/delete':
          return Response.json(await this.delete(box))
        case '/snapshots':
          return Response.json(await this.snapshots(box))
        case '/stats':
          return Response.json(await this.stats(box))
      }
      return new Response(null, { status: StatusCodes.NOT_FOUND })
    } catch (error) {
      if (error instanceof HermitboxFailure)
        return Response.json(
          {
            error: {
              code: error.code,
              message: error.message,
              details: error.details ?? null,
            },
          },
          { status: error.status || StatusCodes.BAD_GATEWAY },
        )
      throw error
    }
  }
}
