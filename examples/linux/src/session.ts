// SPDX-License-Identifier: Apache-2.0
/**
 * One visitor's session, as a Durable Object named by a cookie. It holds the visitor's machines
 * (Hermitbox sandboxes), their snapshots and the timeline (`timeline.ts`), runs the page's verbs
 * through Hermitbox's public API, and carries each machine's terminal between the page and the
 * sandbox's agent. A key typed into a sleeping machine wakes it first, and the wake's time goes
 * back to the page.
 *
 * The verbs: `snapshot` saves a machine's files; `rewind` makes a new sandbox from a snapshot in
 * that machine's place; `fork` makes machine 2 from a snapshot, beside machine 1; `sleep` stops a
 * machine and keeps its files; `close` takes machine 2 away; `reset` deletes everything.
 *
 * An alarm puts awake machines to sleep once nobody types for `idleS` or every page has been
 * closed for `awayS`, renews the leases of the ones still awake, and deletes everything `keepS`
 * after the last visit (`maxAgeS` at most). The Hermitbox key is the Worker's secret and stays
 * here; the page sees sandbox ids, states, names and times.
 *
 * Not for admission across visitors (`capacity.ts`) or the Turnstile check (`worker.ts`).
 */

import { StatusCodes } from 'http-status-codes'
import { MINUTE_S, SECOND_MS } from '../../../control/src/durations.ts'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import { HANG_UP, type LinuxFrame, readPageFrame, toAgent } from './frames.ts'
import {
  HermitboxApi,
  HermitboxFailure,
  type MakeRequest,
} from './hermitbox.ts'
import { type Limits, readLimits, VERB_WINDOW_MS } from './limits.ts'
import {
  type Env,
  type ObjectState,
  type ServerSocket,
  socketPair,
  upgraded,
} from './runtime.ts'
import {
  addEntry,
  addSnapshot,
  type Cleanup,
  type Desk,
  keepUntil,
  kept,
  type Machine,
  machine,
  newDesk,
  placeMachine,
  removeMachine,
  SLOTS,
  type Slot,
  sandboxes,
  snapshot,
  view,
} from './timeline.ts'

/** The image a machine runs: small, with a shell, and admitted by the server preset's default
 * image allowlist (`alpine:`). */
export const DEFAULT_IMAGE = 'alpine:3.22'

/** Where a visitor's files live: the sandbox's data directory, the part a snapshot copies. */
export const HOME = '/data'

/** How often the alarm looks at awake machines. */
const TICK_MS = 30 * SECOND_MS

/** How often a typing visitor's activity is written to storage. */
const SAVE_EVERY_MS = 30 * SECOND_MS

/** Tries to open a terminal on a sandbox just made, restarted or woken. */
const TERMINAL_TRIES = 5
const TERMINAL_RETRY_MS = 400

const SAVED = 'desk'

type Terminal = {
  page: ServerSocket
  agent?: WebSocket
  opening?: Promise<void>
  /** The page's last size, sent to each agent socket as it opens. */
  size?: string
}

/** A wake the cap refused: already told to the page, so not told again as an error. */
class Told extends Error {}

/** Ends a terminal's shell and lets go of its socket. A socket already gone needs nothing. */
function hangUp(agent: WebSocket | undefined) {
  if (!agent) return
  try {
    agent.send(JSON.stringify(HANG_UP))
  } catch {
    // Closed already; its shell went with the sandbox or will go with the next stop.
  }
  agent.close()
}

/** The make request's environment: home in the data directory, and a prompt naming the machine. */
export function environment(slot: Slot): Record<string, string> {
  return { HOME, PS1: `machine${slot}:\\w\\$ ` }
}

/** Reads a slot the page named; anything else is refused. */
export function readSlot(value: unknown): Slot {
  if (value === 1 || value === 2) return value
  throw new HermitboxFailure(
    StatusCodes.BAD_REQUEST,
    'bad_slot',
    'No such machine',
  )
}

export class LinuxSession {
  readonly #api: HermitboxApi
  readonly #limits: Limits
  readonly #terminals = new Map<Slot, Terminal>()
  #desk?: Desk
  #lock: Promise<unknown> = Promise.resolve()
  #savedAt = 0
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
      this.#desk = await state.storage.get<Desk>(SAVED)
    })
  }

  /** Runs verbs one at a time, so two clicks never change the same machine at once. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(work, work)
    this.#lock = next.catch(() => undefined)
    return next
  }

  /** Runs `work` after the verb running now, before the next one, without the visitor waiting
   * for it. Called from inside a verb. */
  #after(work: () => Promise<unknown>) {
    this.#lock = this.#lock.then(work).catch(() => undefined)
  }

  async #save() {
    this.#savedAt = Date.now()
    if (this.#desk) await this.state.storage.put(SAVED, this.#desk)
    else await this.state.storage.delete(SAVED)
  }

  #until() {
    return this.#desk ? keepUntil(this.#desk, this.#limits, SECOND_MS) : null
  }

  #view() {
    return view(this.#desk, this.#until())
  }

  #held(): Desk {
    if (!this.#desk?.machines.length)
      throw new HermitboxFailure(
        StatusCodes.NOT_FOUND,
        'no_machine',
        'You have no machine yet',
      )
    return this.#desk
  }

  #machine(slot: Slot): Machine {
    const held = machine(this.#held(), slot)
    if (!held)
      throw new HermitboxFailure(
        StatusCodes.NOT_FOUND,
        'no_machine',
        `Machine ${slot} is not open`,
      )
    return held
  }

  /** Counts a verb against the visitor's allowance, refusing past it. */
  #count(desk: Desk) {
    const now = Date.now()
    desk.verbs = desk.verbs.filter((at) => now - at < VERB_WINDOW_MS)
    if (desk.verbs.length >= this.#limits.verbsPerWindow)
      throw new HermitboxFailure(
        StatusCodes.TOO_MANY_REQUESTS,
        'slow_down',
        'That is a lot of steps in ten minutes; wait a few minutes and try again',
      )
    desk.verbs.push(now)
    desk.visitedAt = now
  }

  #spec(slot: Slot): MakeRequest {
    const desk = this.#desk
    const end =
      (desk?.createdAt ?? Date.now()) + this.#limits.maxAgeS * SECOND_MS
    const ttl = Math.max(Math.ceil((end - Date.now()) / SECOND_MS), MINUTE_S)
    return {
      network: 'none',
      ttl,
      // If this session ever stops putting it to sleep, Hermitbox does once nothing uses it.
      idle: this.#limits.idleS * 2,
      resources: {
        cpuMillis: this.#limits.cpuMillis,
        memoryMb: this.#limits.memoryMb,
        pidsLimit: this.#limits.pidsLimit,
      },
      require: ['memory-limit', 'cpu-limit', 'private-pids'],
      labels: { demo: 'linux' },
      entrypoint: [...SDK_DEFAULTS.entrypoint],
      env: environment(slot),
    }
  }

  async #capacity(path: string, body: unknown) {
    return this.env.CAPACITY.get(this.env.CAPACITY.idFromName('global')).fetch(
      new Request(`https://capacity${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    )
  }

  /** Asks `capacity.ts` for a lease on an awake machine; a refusal is thrown with its numbers. */
  async #admit(
    session: string,
    box: string,
    options: { fresh?: boolean; replaces?: string } = {},
  ) {
    const response = await this.#capacity('/admit', {
      box,
      session,
      address: this.#desk?.address ?? '',
      fresh: options.fresh ?? false,
      replaces: options.replaces,
    })
    if (!response.ok) {
      const { reason, ...numbers } = (await response.json()) as {
        reason: string
        capacity?: number
        retryAfterS?: number
      }
      throw new HermitboxFailure(response.status, reason, reason, numbers)
    }
  }

  async #release(boxes: string[]) {
    if (boxes.length) await this.#capacity('/release', { boxes })
  }

  /** Makes a sandbox under a lease admitted first, so a refusal changes nothing. */
  async #leased(
    session: string,
    make: () => Promise<{
      value: { id: string; state: Machine['state'] }
      ms: number
    }>,
    options: { fresh?: boolean; replaces?: string } = {},
  ) {
    const pending = `pending-${crypto.randomUUID()}`
    await this.#admit(session, pending, options)
    let made: Awaited<ReturnType<typeof make>>
    try {
      made = await make()
    } catch (error) {
      await this.#release([pending])
      throw error
    }
    await this.#admit(session, made.value.id, { replaces: pending })
    return made
  }

  /** Deletes what a change left behind; a failure leaves it to the sandbox's own ttl. */
  async #cleanup(cleanup: Cleanup) {
    for (const { owner, id } of cleanup.snapshots)
      await this.#api.deleteSnapshot(owner, id).catch(() => undefined)
    for (const id of cleanup.sandboxes)
      await this.#api.delete(id).catch(() => undefined)
  }

  /** A machine leaving the screen: kept stopped for its snapshots, or deleted. */
  async #retire(desk: Desk, old: Machine, cleanup: Cleanup) {
    this.#dropAgent(old.slot)
    await this.#release([old.id])
    if (kept(desk, old.id) && old.state === 'running')
      await this.#api.stop(old.id).catch(() => undefined)
    await this.#cleanup(cleanup)
  }

  /** The visitor's first machine. Concurrent starts (two tabs) share the one being made. */
  start(session: string, address: string) {
    return this.#serial(async () => {
      if (this.#desk?.machines.length) return { ...this.#view(), ms: 0 }
      const now = Date.now()
      this.#desk = newDesk(address, now)
      const made = await this.#leased(
        session,
        () => this.#api.make({ ...this.#spec(1), image: DEFAULT_IMAGE }),
        { fresh: true },
      ).catch(async (error: unknown) => {
        this.#desk = undefined
        throw error
      })
      const desk = this.#desk
      placeMachine(desk, {
        slot: 1,
        id: made.value.id,
        state: made.value.state,
        from: null,
        usedAt: now,
      })
      addEntry(desk, {
        at: Date.now(),
        slot: 1,
        kind: 'start',
        text: 'machine 1 started',
        ms: made.ms,
      })
      await this.#save()
      await this.#schedule()
      return { ...this.#view(), ms: made.ms }
    })
  }

  snapshot(slot: Slot) {
    return this.#serial(async () => {
      const desk = this.#held()
      const held = this.#machine(slot)
      this.#count(desk)
      const wasRunning = held.state === 'running'
      // A running sandbox restarts for its snapshot, and an open shell would hold its stop until
      // the grace period ends: the shell goes first. A sleeping one is copied as it is, stopped.
      this.#dropAgent(slot)
      const taken = await this.#api.snapshot(held.id)
      if (!wasRunning) held.state = 'stopped'
      const { name, cleanup } = addSnapshot(
        desk,
        {
          id: taken.value.id,
          owner: held.id,
          slot,
          at: Date.now(),
          ms: taken.ms,
        },
        this.#limits.snapshots,
      )
      await this.#save()
      await this.#cleanup(cleanup)
      return { ...this.#view(), name, ms: taken.ms, restarted: wasRunning }
    })
  }

  /** A new sandbox from a snapshot, in the place of the machine that took it. */
  rewind(session: string, id: string) {
    return this.#serial(async () => {
      const desk = this.#held()
      const from = this.#snapshot(desk, id)
      this.#count(desk)
      const old = machine(desk, from.slot)
      // The old machine stops first, keeping its files and snapshots, so its room on the host is
      // free for the new one. If the new one fails, the old one is asleep and a key wakes it.
      if (old?.state === 'running') {
        this.#dropAgent(old.slot)
        await this.#api.stop(old.id)
        old.state = 'stopped'
        await this.#release([old.id])
        await this.#save()
      } else if (old) this.#dropAgent(old.slot)
      const made = await this.#leased(session, () =>
        this.#api.fromSnapshot(from.id, this.#spec(from.slot)),
      )
      const cleanup = placeMachine(desk, {
        slot: from.slot,
        id: made.value.id,
        state: made.value.state,
        from: from.name,
        usedAt: Date.now(),
      })
      addEntry(desk, {
        at: Date.now(),
        slot: from.slot,
        kind: 'rewind',
        text: old
          ? `machine ${from.slot} back to ${from.name}`
          : `machine ${from.slot} opened at ${from.name}`,
        ms: made.ms,
      })
      await this.#save()
      // The old machine is stopped or deleted after the answer; the next verb waits for it.
      if (old) this.#after(() => this.#retire(desk, old, cleanup))
      await this.#schedule()
      return { ...this.#view(), slot: from.slot, ms: made.ms }
    })
  }

  /** Machine 2, made from a snapshot, beside machine 1. */
  fork(session: string, id: string) {
    return this.#serial(async () => {
      const desk = this.#held()
      const from = this.#snapshot(desk, id)
      if (machine(desk, 2))
        throw new HermitboxFailure(
          StatusCodes.CONFLICT,
          'two_open',
          'Two machines are open. Close machine 2 to fork again.',
        )
      this.#count(desk)
      const made = await this.#leased(session, () =>
        this.#api.fromSnapshot(from.id, this.#spec(2)),
      )
      placeMachine(desk, {
        slot: 2,
        id: made.value.id,
        state: made.value.state,
        from: from.name,
        usedAt: Date.now(),
      })
      addEntry(desk, {
        at: Date.now(),
        slot: 2,
        kind: 'fork',
        text: `machine 2 forked from ${from.name}`,
        ms: made.ms,
      })
      await this.#save()
      await this.#schedule()
      return { ...this.#view(), slot: 2, ms: made.ms }
    })
  }

  sleep(slot: Slot, why = '') {
    return this.#serial(() => this.#sleep(slot, why))
  }

  async #sleep(slot: Slot, why: string) {
    const desk = this.#held()
    const held = this.#machine(slot)
    if (held.state !== 'running') return { ...this.#view(), ms: 0 }
    this.#dropAgent(slot)
    const slept = await this.#api.sleep(held.id)
    held.state = slept.value.sandbox.state
    await this.#release([held.id])
    const kept = slept.value.tier === 'suspended' ? 'memory kept' : 'files kept'
    addEntry(desk, {
      at: Date.now(),
      slot,
      kind: 'sleep',
      text: `machine ${slot} asleep, ${kept}${why}`,
      ms: slept.ms,
    })
    await this.#save()
    this.#tell(slot, { type: 'linux', event: 'slept', ms: slept.ms })
    return { ...this.#view(), ms: slept.ms, tier: slept.value.tier ?? null }
  }

  /** Takes machine 2 away. Machine 1 stays: rewind it instead. */
  close(slot: Slot) {
    return this.#serial(async () => {
      const desk = this.#held()
      if (slot === 1)
        throw new HermitboxFailure(
          StatusCodes.BAD_REQUEST,
          'keep_one',
          'Machine 1 stays open',
        )
      const old = this.#machine(slot)
      this.#count(desk)
      const cleanup = removeMachine(desk, slot)
      addEntry(desk, {
        at: Date.now(),
        slot,
        kind: 'close',
        text: `machine ${slot} closed`,
      })
      await this.#save()
      this.#tell(slot, { type: 'linux', event: 'replaced' })
      this.#terminals.get(slot)?.page.close()
      this.#terminals.delete(slot)
      this.#after(() => this.#retire(desk, old, cleanup))
      return this.#view()
    })
  }

  /** Deletes every machine and snapshot the visitor holds, and forgets them. */
  reset() {
    return this.#serial(() => this.#reset())
  }

  async #reset() {
    const desk = this.#desk
    for (const slot of SLOTS) {
      this.#dropAgent(slot)
      this.#terminals.get(slot)?.page.close()
      this.#terminals.delete(slot)
    }
    if (desk) {
      const all = sandboxes(desk)
      await this.#release(all)
      for (const id of all) await this.#api.delete(id).catch(() => undefined)
    }
    this.#desk = undefined
    await this.#save()
    await this.state.storage.deleteAlarm()
    return this.#view()
  }

  #snapshot(desk: Desk, id: string) {
    const found = snapshot(desk, id)
    if (!found)
      throw new HermitboxFailure(
        StatusCodes.NOT_FOUND,
        'no_snapshot',
        'That snapshot is gone',
      )
    return found
  }

  /** A visit: the page opened. It counts toward how long the machines are kept. */
  async visit() {
    if (this.#desk) {
      this.#desk.visitedAt = Date.now()
      await this.#save()
      await this.#schedule()
    }
    return this.#view()
  }

  /** The next alarm: soon while a machine is awake, at the end of the keep time otherwise. */
  async #schedule() {
    const desk = this.#desk
    if (!desk) return
    const awake = desk.machines.some((held) => held.state === 'running')
    const until = this.#until() ?? Date.now()
    await this.state.storage.setAlarm(
      awake ? Math.min(Date.now() + TICK_MS, until) : until,
    )
  }

  async alarm() {
    await this.#serial(async () => {
      const desk = this.#desk
      if (!desk) return
      const now = Date.now()
      if (now >= (this.#until() ?? now)) {
        await this.#reset()
        return
      }
      // No page is open here (none is, once this object has been evicted) and none has been for
      // `awayS`; a page that closed without saying so counts as long gone.
      const away =
        this.#terminals.size === 0 &&
        now - (desk.leftAt ?? 0) >= this.#limits.awayS * SECOND_MS
      for (const held of [...desk.machines]) {
        if (held.state !== 'running') continue
        const idle = now - held.usedAt >= this.#limits.idleS * SECOND_MS
        if (!away && !idle) continue
        const why = away
          ? ', after you left'
          : `, after ${Math.round(this.#limits.idleS / MINUTE_S)} minutes without a key`
        await this.#sleep(held.slot, why).catch(() => undefined)
      }
      const awake = desk.machines
        .filter((held) => held.state === 'running')
        .map((held) => held.id)
      if (awake.length) await this.#capacity('/renew', { boxes: awake })
      if (this.#savedAt < now - SAVE_EVERY_MS) await this.#save()
    })
    await this.#schedule()
  }

  #tell(slot: Slot, frame: LinuxFrame) {
    try {
      this.#terminals.get(slot)?.page.send(JSON.stringify(frame))
    } catch {
      // The page has gone; nothing to tell.
    }
  }

  #dropAgent(slot: Slot) {
    const terminal = this.#terminals.get(slot)
    if (!terminal) return
    hangUp(terminal.agent)
    terminal.agent = undefined
  }

  /** The page's terminal socket for a machine. The agent's end opens on the first keystroke or
   * an `open` frame, waking the machine first when it sleeps. A resize alone opens nothing, so
   * loading the page never wakes a sleeping machine. */
  terminal(session: string, slot: Slot) {
    this.#machine(slot)
    const { client, server } = socketPair()
    server.accept()
    // One terminal per machine: an older page (another tab) is told it was replaced.
    const previous = this.#terminals.get(slot)
    if (previous) {
      this.#tell(slot, { type: 'linux', event: 'replaced' })
      hangUp(previous.agent)
      previous.page.close()
    }
    const terminal: Terminal = { page: server }
    this.#terminals.set(slot, terminal)
    if (this.#desk) this.#desk.leftAt = undefined
    const queued: string[] = []
    server.addEventListener('message', (event) => {
      const frame = readPageFrame(event.data)
      if (!frame) return
      if (frame.type === 'open') {
        if (!terminal.agent) this.#opening(session, slot, terminal, queued)
        return
      }
      const text = JSON.stringify(toAgent(frame))
      if (frame.type === 'resize') {
        terminal.size = text
        if (terminal.agent && !terminal.opening) terminal.agent.send(text)
        return
      }
      this.#typed(slot)
      if (terminal.agent && !terminal.opening) {
        terminal.agent.send(text)
        return
      }
      queued.push(text)
      this.#opening(session, slot, terminal, queued)
    })
    server.addEventListener('close', () => {
      hangUp(terminal.agent)
      if (this.#terminals.get(slot) === terminal) this.#terminals.delete(slot)
      if (this.#terminals.size === 0 && this.#desk) {
        this.#desk.leftAt = Date.now()
        void this.#save().then(() => this.#schedule())
      }
    })
    return upgraded(client)
  }

  /** A key reached a machine: it is in use, and so is the visit. */
  #typed(slot: Slot) {
    const desk = this.#desk
    const held = desk && machine(desk, slot)
    if (!desk || !held) return
    const now = Date.now()
    held.usedAt = now
    desk.visitedAt = now
  }

  /** Opens the agent's end once, then sends what was typed while it opened. */
  #opening(session: string, slot: Slot, terminal: Terminal, queued: string[]) {
    terminal.opening ??= this.#serial(() => this.#open(session, slot, terminal))
      .then(() => {
        for (const waiting of queued.splice(0)) terminal.agent?.send(waiting)
      })
      .catch((error: unknown) => {
        queued.splice(0)
        if (error instanceof Told) return
        this.#tell(slot, {
          type: 'linux',
          event: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        terminal.opening = undefined
      })
  }

  /** Wakes the machine under a lease, timed from the key that asked. A full demo is told. */
  async #wake(session: string, held: Machine, started: number) {
    try {
      await this.#admit(session, held.id)
    } catch (error) {
      if (error instanceof HermitboxFailure && error.code === 'full') {
        this.#tell(held.slot, {
          type: 'linux',
          event: 'full',
          message: String(
            (error.details as { capacity?: number })?.capacity ?? '',
          ),
        })
        throw new Told()
      }
      throw error
    }
    this.#tell(held.slot, { type: 'linux', event: 'waking' })
    const woke = await this.#api.wake(held.id).catch(async (error) => {
      await this.#release([held.id])
      throw error
    })
    held.state = woke.value.sandbox.state
    return { started, tier: woke.value.tier }
  }

  async #open(session: string, slot: Slot, terminal: Terminal) {
    const desk = this.#desk
    const held = desk && machine(desk, slot)
    if (!desk || !held || this.#terminals.get(slot) !== terminal) return
    const started = Date.now()
    let woke: { started: number; tier?: string } | undefined
    if (held.state !== 'running')
      woke = await this.#wake(session, held, started)
    let agent: WebSocket | undefined
    for (let attempt = 1; !agent; attempt += 1)
      agent = await this.#api.terminal(held.id).catch(async (error) => {
        // Hermitbox may have put it to sleep itself (its own idle timer): wake it and go on.
        if (!woke) {
          held.state = (await this.#api.view(held.id)).state
          if (held.state !== 'running') {
            woke = await this.#wake(session, held, started)
            return undefined
          }
        }
        if (attempt >= TERMINAL_TRIES) throw error
        await new Promise((resolve) => setTimeout(resolve, TERMINAL_RETRY_MS))
        return undefined
      })
    terminal.agent = agent
    // The wake's line goes out before the shell's first prompt: nothing reaches the page from the
    // agent until its listener is added, in this same turn.
    const ms = woke && Date.now() - woke.started
    if (woke)
      this.#tell(slot, {
        type: 'linux',
        event: 'woke',
        ms,
        ...(woke.tier ? { tier: woke.tier } : {}),
      })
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
    if (woke) {
      addEntry(desk, {
        at: Date.now(),
        slot,
        kind: 'wake',
        text: `machine ${slot} woke on a key`,
        ms,
      })
      await this.#save()
      await this.#schedule()
      await this.#capacity('/woke', { ms }).catch(() => undefined)
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const session = request.headers.get('x-linux-session') ?? ''
    try {
      if (url.pathname === '/terminal')
        return this.terminal(
          session,
          readSlot(Number(url.searchParams.get('slot'))),
        )
      if (url.pathname === '/state') return Response.json(await this.visit())
      const body = (await request.json().catch(() => ({}))) as {
        slot?: unknown
        snapshot?: unknown
      }
      const id = typeof body.snapshot === 'string' ? body.snapshot : ''
      switch (url.pathname) {
        case '/start':
          return Response.json(
            await this.start(
              session,
              request.headers.get('x-linux-address') ?? '',
            ),
          )
        case '/snapshot':
          return Response.json(await this.snapshot(readSlot(body.slot)))
        case '/rewind':
          return Response.json(await this.rewind(session, id))
        case '/fork':
          return Response.json(await this.fork(session, id))
        case '/sleep':
          return Response.json(await this.sleep(readSlot(body.slot)))
        case '/close':
          return Response.json(await this.close(readSlot(body.slot)))
        case '/reset':
          return Response.json(await this.reset())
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
