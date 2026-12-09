// SPDX-License-Identifier: Apache-2.0
/**
 * One visitor's computer, as a Durable Object named by their cookie: the id of their Hermitbox
 * sandbox, when it was made and last used, the ports it serves, and the terminal between the page
 * and the sandbox's agent. When a page opens the terminal it wakes the computer, if it sleeps, and
 * sends back how long the wake took and how long it had slept. A minute after the last page
 * closes it puts the computer to sleep, which keeps its files and frees its memory. An alarm
 * deletes it a day after its last visit, or a week after it was made.
 *
 * The Hermitbox key is the Worker's secret and stays here; the page sees the computer's id,
 * state, times and served URLs, never a key or a token. Turnstile is checked by `worker.ts`
 * before `/start`; the caps are `capacity.ts`'s.
 */

import { StatusCodes } from 'http-status-codes'
import { type BoxFrame, readPageFrame, toAgent } from './frames.ts'
import {
  HermitboxApi,
  HermitboxFailure,
  type MakeRequest,
  type SandboxView,
} from './hermitbox.ts'
import { DEFAULT_IMAGE, entrypoint, environment, REGISTRIES } from './inside.ts'
import { type Limits, readLimits, SECOND_MS } from './limits.ts'
import {
  type Env,
  type ObjectState,
  type ServerSocket,
  socketPair,
  upgraded,
} from './runtime.ts'
import {
  handle,
  readPort,
  readServe,
  type Served,
  serve,
  unserve,
} from './serve.ts'

/** The label every computer carries, so the demo's sandboxes can be told apart on a shared host. */
export const LABELS = { demo: 'box' }

/** A wake as the page shows it. */
export type Wake = {
  at: number
  ms: number
  tier: string | null
  asleepMs: number | null
}

type Saved = {
  /** This object's own id, the ledger's key for it. */
  computer: string
  sandbox: string
  address: string
  madeAt: number
  /** When a page was last attached or left. */
  usedAt: number
  state: SandboxView['state']
  /** When this object put it to sleep, or `null` while awake. */
  asleepSince: number | null
  /** How long the first make took, for the page's first line. */
  madeMs: number
  lastWake: Wake | null
  served: Served[]
}

type Terminal = {
  page: ServerSocket
  agent?: WebSocket
  opening?: Promise<void>
  size?: string
}

/** What the page sees of a computer: no key, no token. */
export type ComputerView = {
  id: string
  state: SandboxView['state']
  madeAt: number
  madeMs: number
  endsAt: number
  asleepSince: number | null
  lastWake: Wake | null
  served: Served[]
}

const SAVED = 'computer'

/** When a computer goes by itself: a day after its last visit, a week after it was made. */
export function endsAt(
  saved: { madeAt: number; usedAt: number },
  limits: Limits,
) {
  return Math.min(
    saved.usedAt + limits.keepS * SECOND_MS,
    saved.madeAt + limits.maxAgeS * SECOND_MS,
  )
}

/** The make request: the image, its entrypoint and environment, the registries it may reach,
 * one unit of memory and CPU it `require`s the host to enforce, spare ports for `serve`, an idle
 * sleep and a `ttl` at the week's end, so Hermitbox deletes it even if this object never does. */
export function makeRequest(
  limits: Limits,
  image = DEFAULT_IMAGE,
): MakeRequest {
  return {
    image,
    entrypoint: entrypoint(),
    env: environment(),
    egress: { allow: REGISTRIES },
    resources: {
      cpuMillis: limits.cpuMillis,
      memoryMb: limits.memoryMb,
      pidsLimit: limits.pidsLimit,
    },
    require: [
      'memory-limit',
      'cpu-limit',
      'private-pids',
    ] as MakeRequest['require'],
    sparePorts: limits.ports,
    idle: limits.idleS,
    ttl: limits.maxAgeS,
    labels: LABELS,
  }
}

export class Computer {
  readonly #api: HermitboxApi
  readonly #limits: Limits
  #terminal?: Terminal
  #saved?: Saved
  #starting?: Promise<ComputerView & { ms: number }>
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

  async #save() {
    if (this.#saved) await this.state.storage.put(SAVED, this.#saved)
  }

  #view(): ComputerView | null {
    const saved = this.#saved
    if (!saved) return null
    return {
      id: saved.sandbox,
      state: saved.state,
      madeAt: saved.madeAt,
      madeMs: saved.madeMs,
      endsAt: endsAt(saved, this.#limits),
      asleepSince: saved.asleepSince,
      lastWake: saved.lastWake,
      served: saved.served,
    }
  }

  #mine(): Saved {
    if (!this.#saved)
      throw new HermitboxFailure(
        StatusCodes.NOT_FOUND,
        'no_computer',
        'You have no computer here yet',
      )
    return this.#saved
  }

  async #capacity(path: string, body: unknown) {
    const capacity = this.env.CAPACITY.get(
      this.env.CAPACITY.idFromName('global'),
    )
    return capacity.fetch(
      new Request(`https://capacity${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    )
  }

  /** Asks `capacity.ts` to count this computer awake; a refusal is thrown with its reason as the
   * code and the counts as its details. */
  async #admit(
    computer: string,
    address: string,
    fresh: boolean,
    ends: number,
  ) {
    const response = await this.#capacity('/admit', {
      computer,
      address,
      fresh,
      endsAt: ends,
    })
    if (!response.ok) {
      const { reason, ...counts } = (await response.json()) as {
        reason: string
      }
      throw new HermitboxFailure(response.status, reason, reason, counts)
    }
  }

  /** The visitor's computer, made on the first call; a second tab shares the one being made. */
  start(computer: string, address: string) {
    const view = this.#view()
    if (view) return Promise.resolve({ ...view, ms: 0 })
    this.#starting ??= this.#start(computer, address).finally(() => {
      this.#starting = undefined
    })
    return this.#starting
  }

  async #start(computer: string, address: string) {
    const now = Date.now()
    const ends = endsAt({ madeAt: now, usedAt: now }, this.#limits)
    await this.#admit(computer, address, true, ends)
    let made: Awaited<ReturnType<HermitboxApi['make']>>
    try {
      made = await this.#api.make(
        makeRequest(this.#limits, this.env.BOX_IMAGE || undefined),
      )
    } catch (error) {
      await this.#capacity('/forget', { computer })
      throw error
    }
    this.#saved = {
      computer,
      sandbox: made.value.id,
      address,
      madeAt: now,
      usedAt: now,
      state: made.value.state,
      asleepSince: null,
      madeMs: made.ms,
      lastWake: null,
      served: [],
    }
    await this.#save()
    // Until a page attaches its terminal, the computer counts as left: a tab closed while it
    // was being made puts it to sleep soon.
    await this.#letGo()
    return { ...(this.#view() as ComputerView), ms: made.ms }
  }

  /** `hermitbox sleep`: asleep now, its files kept; the page's next key wakes it. */
  async sleep(computer: string) {
    const saved = this.#mine()
    this.#dropAgent()
    const slept = await this.#api.sleep(saved.sandbox)
    await this.#rested(computer, slept.value.sandbox.state)
    this.#tell({ type: 'box', event: 'slept', ms: slept.ms })
    return {
      ...(this.#view() as ComputerView),
      ms: slept.ms,
      tier: slept.value.tier ?? null,
    }
  }

  async #rested(computer: string, state: SandboxView['state']) {
    const saved = this.#mine()
    saved.state = state
    saved.asleepSince = Date.now()
    await this.#save()
    await this.#capacity('/rest', {
      computer,
      endsAt: endsAt(saved, this.#limits),
    })
  }

  async serve(body: Record<string, unknown>) {
    const saved = this.#mine()
    const request = readServe(body)
    const box = await handle(
      this.env.HERMITBOX_API_URL,
      this.env.HERMITBOX_API_KEY,
      saved.sandbox,
    )
    const served = await serve(box, request)
    saved.served = [
      ...saved.served.filter((held) => held.port !== served.port),
      { port: served.port, url: served.url, command: served.command },
    ].sort((a, b) => a.port - b.port)
    await this.#save()
    return { ...served, computer: this.#view() }
  }

  async unserve(body: Record<string, unknown>) {
    const saved = this.#mine()
    const port = readPort(body.port)
    const box = await handle(
      this.env.HERMITBOX_API_URL,
      this.env.HERMITBOX_API_KEY,
      saved.sandbox,
    )
    const stopped = await unserve(box, port)
    saved.served = saved.served.filter((held) => held.port !== port)
    await this.#save()
    return { ...stopped, computer: this.#view() }
  }

  /** `hermitbox delete`: the computer and everything in it go now. */
  async delete(computer: string) {
    const saved = this.#mine()
    this.#tell({ type: 'box', event: 'closed' })
    this.#dropAgent()
    this.#terminal?.page.close()
    this.#terminal = undefined
    const ms = await this.#remove(computer, saved)
    return { deleted: saved.sandbox, ms }
  }

  /** Deletes the sandbox (one already gone counts as deleted), and forgets it here and in the
   * ledger. */
  async #remove(computer: string, saved: Saved) {
    let ms = 0
    try {
      ms = (await this.#api.delete(saved.sandbox)).ms
    } catch (error) {
      if (
        !(error instanceof HermitboxFailure) ||
        error.status !== StatusCodes.NOT_FOUND
      )
        throw error
    }
    await this.#capacity('/forget', { computer })
    this.#saved = undefined
    await this.state.storage.delete(SAVED)
    await this.state.storage.deleteAlarm()
    return ms
  }

  /** No page is left: the computer sleeps `leaveS` from now. */
  async #letGo() {
    const saved = this.#saved
    if (!saved || this.#terminal) return
    saved.usedAt = Date.now()
    await this.#save()
    await this.state.storage.setAlarm(
      Math.min(
        endsAt(saved, this.#limits),
        Date.now() + this.#limits.leaveS * SECOND_MS,
      ),
    )
  }

  /** The alarm: past its end, the computer is deleted; with no page left and awake, it sleeps;
   * either way the next alarm is its end. The object's own name is the ledger's key. */
  async alarm() {
    const saved = this.#saved
    if (!saved) return
    const computer = saved.computer
    if (Date.now() >= endsAt(saved, this.#limits)) {
      if (this.#terminal) {
        this.#tell({ type: 'box', event: 'closed' })
        this.#terminal.agent?.close()
        this.#terminal.page.close()
        this.#terminal = undefined
      }
      await this.#remove(computer, saved).catch(async () => {
        // Hermitbox answered with something else: try again in a minute.
        await this.state.storage.setAlarm(
          Date.now() + this.#limits.leaveS * SECOND_MS,
        )
      })
      return
    }
    if (!this.#terminal && saved.asleepSince === null) {
      try {
        const slept = await this.#api.sleep(saved.sandbox)
        await this.#rested(computer, slept.value.sandbox.state)
      } catch (error) {
        // Already asleep (Hermitbox's idle timer came first) counts as asleep.
        if (
          error instanceof HermitboxFailure &&
          error.status === StatusCodes.CONFLICT
        )
          await this.#rested(computer, 'sleeping')
        else {
          await this.state.storage.setAlarm(
            Date.now() + this.#limits.leaveS * SECOND_MS,
          )
          return
        }
      }
    }
    if (this.#terminal) saved.usedAt = Date.now()
    await this.#save()
    await this.state.storage.setAlarm(endsAt(saved, this.#limits))
  }

  #tell(frame: BoxFrame) {
    try {
      this.#terminal?.page.send(JSON.stringify(frame))
    } catch {
      // The page has gone; nothing to tell.
    }
  }

  #dropAgent() {
    if (!this.#terminal) return
    this.#terminal.agent?.close()
    this.#terminal.agent = undefined
  }

  /** The page's terminal socket. The agent's end opens on an `open` frame or the first key,
   * waking the computer first when it sleeps. One page at a time: an older one (another tab) is
   * told it was replaced. */
  terminal(computer: string, address: string) {
    this.#mine()
    const { client, server } = socketPair()
    server.accept()
    if (this.#terminal) {
      this.#tell({ type: 'box', event: 'replaced' })
      this.#terminal.agent?.close()
      this.#terminal.page.close()
    }
    const terminal: Terminal = { page: server }
    this.#terminal = terminal
    const queued: string[] = []
    const open = () => {
      terminal.opening ??= this.#open(computer, address, terminal)
        .then(() => {
          for (const waiting of queued.splice(0)) terminal.agent?.send(waiting)
        })
        .catch((error: unknown) => {
          queued.length = 0
          if (error instanceof HermitboxFailure && error.code === 'awake_full')
            this.#tell({ type: 'box', event: 'full', details: error.details })
          else
            this.#tell({
              type: 'box',
              event: 'error',
              message: error instanceof Error ? error.message : String(error),
            })
        })
        .finally(() => {
          terminal.opening = undefined
        })
    }
    server.addEventListener('message', (event) => {
      const frame = readPageFrame(event.data)
      if (!frame) return
      if (frame.type === 'open') {
        if (!terminal.agent) open()
        return
      }
      if (frame.type === 'prompt') {
        if (terminal.opening) return
        if (terminal.agent) {
          this.#tell({ type: 'box', event: 'enter' })
          terminal.agent.send(
            JSON.stringify(toAgent({ type: 'stdin', data: '\r' })),
          )
        } else open()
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
      open()
    })
    server.addEventListener('close', () => {
      terminal.agent?.close()
      if (this.#terminal === terminal) this.#terminal = undefined
      void this.#letGo()
    })
    return upgraded(client)
  }

  /** Wakes the computer if it sleeps (counted awake first, so a full demo refuses before a
   * wake), then opens the agent's terminal. The wake's time and the sleep before it go back to
   * the page. */
  async #open(computer: string, address: string, terminal: Terminal) {
    const saved = this.#mine()
    await this.#admit(computer, address, false, endsAt(saved, this.#limits))
    const view = await this.#api.view(saved.sandbox)
    if (view.state !== 'running') {
      this.#tell({ type: 'box', event: 'waking' })
      const since = Math.max(
        saved.asleepSince ?? 0,
        Date.parse(view.updatedAt ?? '') || 0,
      )
      const woke = await this.#api.wake(saved.sandbox)
      const wake: Wake = {
        at: Date.now(),
        ms: woke.ms,
        tier: woke.value.tier ?? null,
        asleepMs: since > 0 ? Math.max(0, Date.now() - woke.ms - since) : null,
      }
      saved.lastWake = wake
      saved.state = woke.value.sandbox.state
      this.#tell({
        type: 'box',
        event: 'woke',
        ms: wake.ms,
        ...(wake.tier ? { tier: wake.tier } : {}),
        ...(wake.asleepMs === null ? {} : { asleepMs: wake.asleepMs }),
      })
    } else {
      this.#tell({
        type: 'box',
        event: 'awake',
        ...(saved.state === 'running' ? {} : { byUrl: true }),
      })
      saved.state = view.state
    }
    saved.asleepSince = null
    saved.usedAt = Date.now()
    await this.#save()
    await this.state.storage.setAlarm(endsAt(saved, this.#limits))
    const agent = await this.#agentSocket(saved.sandbox)
    if (this.#terminal !== terminal) {
      agent.close()
      return
    }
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
  }

  /** The agent's terminal, tried again for a few seconds: a computer just woken can take a
   * moment before its agent answers. */
  async #agentSocket(sandbox: string) {
    const started = Date.now()
    for (;;) {
      try {
        return await this.#api.terminal(sandbox)
      } catch (error) {
        if (Date.now() - started > 10 * SECOND_MS) throw error
        await new Promise((resolve) => setTimeout(resolve, SECOND_MS / 4))
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const computer = request.headers.get('x-box-computer') ?? ''
    const address = request.headers.get('x-box-address') ?? ''
    try {
      if (url.pathname === '/terminal') return this.terminal(computer, address)
      if (url.pathname === '/state')
        return Response.json({ computer: this.#view() })
      const body = (await request.json().catch(() => ({}))) as Record<
        string,
        unknown
      >
      switch (url.pathname) {
        case '/start':
          return Response.json(await this.start(computer, address))
        case '/sleep':
          return Response.json(await this.sleep(computer))
        case '/serve':
          return Response.json(await this.serve(body))
        case '/unserve':
          return Response.json(await this.unserve(body))
        case '/delete':
          return Response.json(await this.delete(computer))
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
