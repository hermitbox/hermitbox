// SPDX-License-Identifier: Apache-2.0
/** The app builder's projects, each a Hermitbox sandbox made from the `vite-react` template with
 * PostgreSQL beside it: a turn runs the coding agent in the sandbox and saves a snapshot as a
 * version; a version can be restored or forked into a second project side by side; a project
 * sleeps when idle and wakes when its preview is opened. Opened to anyone, each sandbox gets the
 * units, egress and lifetime public.ts read, and an app past its lifetime is deleted with every
 * sandbox and snapshot it made. Everything goes through the public SDK.
 * Not for HTTP (serve.ts), agents (agents.ts), or what the sandbox shows of itself (inspect.ts). */
import {
  type Duration,
  type Hermitbox,
  HermitboxError,
  type Sandbox,
  type SandboxOptions,
} from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import {
  type AgentName,
  agentTurn,
  installAgent,
  readStep,
  type Step,
} from './agents.ts'
import { expiry, minutesLeft } from './public.ts'
import { Store } from './store.ts'

export type Version = {
  n: number
  snapshot: string
  sandbox: string
  prompt: string
  at: string
}
export type Project = {
  id: string
  owner: string
  name: string
  sandbox: string
  previewUrl?: string
  versions: Version[]
  parent?: { project: string; version: number }
  /** `agent@sandbox` for each agent installed in a sandbox; a fork or a restore carries them. */
  agentIn: string[]
  createdAt?: string
  /** What the builder asked Hermitbox to guarantee, and why it got less, if it did. */
  required: string[]
  refused?: string
}
export type Event =
  | { type: 'step'; step: Step }
  | { type: 'turn'; running: boolean; prompt?: string }
  | { type: 'version'; version: Version; ms?: number }
  | { type: 'project'; project: Project }
  | { type: 'error'; message: string }

const TEMPLATE = 'vite-react'
/** The guarantee that keeps a generated app off the host and private networks. */
const KEEP_OFF_HOST: NonNullable<SandboxOptions['require']> = ['host-firewall']
/** What every sandbox of a builder may be given: its units, the hosts it reaches, how long an app
 * lives. */
export type Place = {
  units?: number
  egress?: string[]
  lifetimeMinutes?: number
  /** The label that marks this builder's sandboxes, so two builders sharing one Hermitbox project
   * each sweep only their own. */
  label?: string
}
const LABEL = 'app-builder.project'
const ATTEMPT = 'app-builder.attempt'
const TURN_TIMEOUT = '20m'
/** How long a turn waits for the preview before the agent starts anyway. */
const REPAIR_WAIT = '15s'

export class Builder {
  readonly store: Store<Project>
  #busy = new Set<string>()
  /** Apps whose first sandbox is being made, which a sweep must leave alone. */
  #making = new Set<string>()
  #listeners = new Map<string, Set<(event: Event) => void>>()
  #history = new Map<string, Event[]>()
  constructor(
    readonly hb: Hermitbox,
    readonly agent: AgentName,
    private keys: Record<string, string>,
    statePath: string,
    private idle: SandboxOptions['idle'] = '5m',
    readonly place: Place = {},
  ) {
    this.store = new Store(statePath)
    this.label = place.label ?? LABEL
  }
  readonly label: string

  /** Follow one project's events: what happened so far this run, then each as it comes. */
  listen(id: string, listener: (event: Event & { replay?: true }) => void) {
    // What happened before this listener came is marked, so a page can draw it without timings.
    for (const event of this.#history.get(id) ?? [])
      listener({ ...event, replay: true })
    const set = this.#listeners.get(id) ?? new Set()
    this.#listeners.set(id, set)
    set.add(listener)
    return () => set.delete(listener)
  }
  building(id: string) {
    return this.#busy.has(id)
  }
  private emit(id: string, event: Event) {
    const history = this.#history.get(id) ?? []
    history.push(event)
    this.#history.set(id, history.slice(-200))
    // A page whose stream has closed (its tab went away, its metrics stream broke) mustn't fail
    // the turn or restore that told it: it stops listening.
    const listeners = this.#listeners.get(id) ?? new Set()
    for (const listener of listeners)
      try {
        listener(event)
      } catch {
        listeners.delete(listener)
      }
  }
  private save(project: Project) {
    this.store.put(project.id, project)
    this.emit(project.id, { type: 'project', project })
    return project
  }
  get(id: string) {
    const project = this.store.get(id)
    if (!project)
      throw new HermitboxError(
        StatusCodes.NOT_FOUND,
        'not_found',
        'No project with that id',
      )
    return project
  }

  /** What each of this project's sandboxes is made with: its timers, units and egress. */
  private made(createdAt: string, labels: Record<string, string>) {
    const { units, egress, lifetimeMinutes } = this.place
    return {
      idle: this.idle,
      labels,
      ...(units ? { units } : {}),
      ...(egress ? { egress: { allow: egress } } : {}),
      ...(lifetimeMinutes
        ? {
            ttl: `${minutesLeft(createdAt, lifetimeMinutes, new Date())}m` as const,
          }
        : {}),
    }
  }

  /** A new project: a sandbox from the template, asked to keep the app off the host. A host that
   * can't promise that refuses by name; the project is then made without it and says so. */
  /** Holds a place for a new app when fewer than `most` are alive or being made, atomically:
   * its id, or nothing when there is no room. `release` gives an unused place back. */
  reserve(most?: number) {
    if (most && this.live().length + this.#making.size >= most) return undefined
    const id = crypto.randomUUID()
    this.#making.add(id)
    return id
  }
  release(id: string) {
    this.#making.delete(id)
  }

  async create(owner: string, name: string, place?: string) {
    const id = place ?? this.reserve() ?? crypto.randomUUID()
    this.#making.add(id)
    try {
      return await this.creating(id, owner, name)
    } finally {
      this.#making.delete(id)
    }
  }
  private async creating(id: string, owner: string, name: string) {
    const createdAt = new Date().toISOString()
    const base = {
      template: TEMPLATE,
      services: ['postgres' as const],
      ...this.made(createdAt, { [this.label]: id }),
    }
    let box: Sandbox
    let refused: string | undefined
    const attempt = crypto.randomUUID()
    try {
      box = await this.hb.sandbox({
        ...base,
        require: KEEP_OFF_HOST,
        labels: { ...base.labels, [ATTEMPT]: attempt },
      })
    } catch (error) {
      // Only the placement's refusal (no node offers the guarantee, as `hermitbox create`
      // reads it too); a made sandbox that failed later is not retried.
      if (
        !(error instanceof HermitboxError) ||
        !['no_room', 'unsupported'].includes(error.code)
      )
        throw error
      refused = `${error.code}: ${error.message}`
      // Control keeps a refused creation to place later; this one is made another way.
      for (const left of await this.hb.sandboxes({
        labels: { [ATTEMPT]: attempt },
      }))
        await left.delete()
      box = await this.hb.sandbox(base)
    }
    return this.save({
      id,
      owner,
      name,
      sandbox: box.id,
      previewUrl: box.previewUrl,
      versions: [],
      agentIn: [],
      required: refused ? [] : [...KEEP_OFF_HOST],
      refused,
      createdAt,
    })
  }

  /** The project's sandbox, awake, with its preview ready. */
  async awake(project: Project, previewWait?: Duration) {
    const box = await this.hb.sandbox(project.sandbox, { wake: true })
    if (box.state === 'stopped') await box.start()
    if (box.state !== 'running') await box.waitUntil('running')
    await box.preparePreview({ timeout: previewWait })
    if (box.previewUrl && box.previewUrl !== project.previewUrl)
      this.save({ ...project, previewUrl: box.previewUrl })
    return box
  }

  /** One request: the agent works in the sandbox, then the result is saved as a version. */
  async turn(
    id: string,
    prompt: string,
    visitor?: { agent: AgentName; keys: Record<string, string> },
  ) {
    // A visitor's key is used for this turn alone: it is never saved, sent to the page or logged.
    const agent = visitor?.agent ?? this.agent
    const keys = visitor?.keys ?? this.keys
    if (this.#busy.has(id))
      throw new HermitboxError(
        StatusCodes.CONFLICT,
        'busy',
        'This project is already building',
      )
    this.#busy.add(id)
    this.emit(id, { type: 'turn', running: true, prompt })
    try {
      let project = this.get(id)
      // A broken preview mustn't stop the turn that repairs it: wait for it briefly, then go on.
      let box: Sandbox
      try {
        // The handle that prepared the preview is the one whose snapshot waits for it again.
        box = await this.awake(project, REPAIR_WAIT)
      } catch (error) {
        if (
          !(error instanceof HermitboxError) ||
          error.code !== 'template_not_ready'
        )
          throw error
        this.emit(id, {
          type: 'step',
          step: {
            kind: 'text',
            text: "The preview isn't answering; the agent works on it anyway.",
          },
        })
        box = await this.hb.sandbox(project.sandbox, { wake: false })
      }
      if (!project.agentIn.includes(`${agent}@${box.id}`)) {
        this.emit(id, {
          type: 'step',
          step: { kind: 'tool', name: 'Install', detail: agent },
        })
        await installAgent(box, agent)
        project = this.save({
          ...project,
          agentIn: [...project.agentIn, `${agent}@${box.id}`],
        })
      }
      const { command, env } = agentTurn(agent, prompt, keys)
      const stream = box.stream(command, { env, timeout: TURN_TIMEOUT })
      for await (const line of stream.lines())
        for (const step of readStep(line)) this.emit(id, { type: 'step', step })
      const result = await stream.result()
      if (result.code !== 0)
        this.emit(id, {
          type: 'step',
          step: {
            kind: 'done',
            text: `The agent exited with ${result.code}`,
            failed: true,
          },
        })
      return await this.keep(this.get(id), box, prompt)
    } catch (error) {
      this.emit(id, {
        type: 'error',
        message: String((error as Error).message),
      })
      throw error
    } finally {
      this.#busy.delete(id)
      this.emit(id, { type: 'turn', running: false })
    }
  }

  /** Save the sandbox as the project's next version. */
  private async keep(project: Project, box: Sandbox, prompt: string) {
    const started = performance.now()
    const snapshot = await box.snapshot()
    const ms = Math.round(performance.now() - started)
    const version: Version = {
      n: (project.versions.at(-1)?.n ?? 0) + 1,
      snapshot: snapshot.id,
      sandbox: box.id,
      prompt,
      at: new Date().toISOString(),
    }
    this.save({ ...project, versions: [...project.versions, version] })
    this.emit(project.id, { type: 'version', version, ms })
    return version
  }

  private async snapshotOf(project: Project, n: number) {
    const version = project.versions.find((each) => each.n === n)
    if (!version)
      throw new HermitboxError(
        StatusCodes.NOT_FOUND,
        'not_found',
        `No version ${n} in this project`,
      )
    const source = await this.hb.sandbox(version.sandbox, { wake: false })
    const snapshot = (await source.snapshots()).find(
      (each) => each.id === version.snapshot,
    )
    if (!snapshot)
      throw new HermitboxError(
        StatusCodes.NOT_FOUND,
        'not_found',
        `Version ${n}'s snapshot is gone`,
      )
    return { version, snapshot }
  }

  /** Step back: the project continues from a fork of that version. The sandbox it leaves is
   * stopped, not deleted, since it holds the snapshots of the versions made in it. */
  async restore(id: string, n: number) {
    // A turn and a restore both move the project to another sandbox; one at a time.
    if (this.#busy.has(id))
      throw new HermitboxError(
        StatusCodes.CONFLICT,
        'busy',
        'This project is building; step back when it is done',
      )
    this.#busy.add(id)
    try {
      return await this.restoring(id, n)
    } finally {
      this.#busy.delete(id)
    }
  }
  private async restoring(id: string, n: number) {
    const project = this.get(id)
    const { version, snapshot } = await this.snapshotOf(project, n)
    const fork = await snapshot.fork(
      this.made(project.createdAt ?? new Date().toISOString(), {
        [this.label]: id,
      }),
    )
    const left = await this.hb.sandbox(project.sandbox, { wake: false })
    if (left.state === 'running') await left.stop()
    return this.save({
      ...project,
      sandbox: fork.id,
      previewUrl: fork.previewUrl,
      versions: project.versions.filter((each) => each.n <= n),
      agentIn: carried(project.agentIn, version.sandbox, fork.id),
    })
  }

  /** A second project from one version, to try another idea beside the first. */
  /** A fork keeps its source's lifetime: the versions it starts with are the source's snapshots,
   * which go when the source does. */
  async fork(id: string, n: number, place?: string) {
    const forkId = place ?? crypto.randomUUID()
    this.#making.add(forkId)
    try {
      const project = this.get(id)
      const { version, snapshot } = await this.snapshotOf(project, n)
      const createdAt = project.createdAt ?? new Date().toISOString()
      const fork = await snapshot.fork(
        this.made(createdAt, { [this.label]: forkId }),
      )
      return this.forked(project, n, version.sandbox, forkId, fork, createdAt)
    } finally {
      this.#making.delete(forkId)
    }
  }
  private forked(
    project: Project,
    n: number,
    from: string,
    forkId: string,
    fork: Sandbox,
    createdAt: string,
  ) {
    return this.save({
      ...project,
      id: forkId,
      name: `${project.name} (fork of v${n})`,
      sandbox: fork.id,
      previewUrl: fork.previewUrl,
      versions: project.versions.filter((each) => each.n <= n),
      parent: { project: project.id, version: n },
      agentIn: carried(project.agentIn, from, fork.id),
      createdAt,
    })
  }

  /** Apps alive now: all of them, or those whose lifetime hasn't passed. */
  live(now = new Date()) {
    const minutes = this.place.lifetimeMinutes
    return this.store
      .all()
      .filter(
        (project) =>
          !minutes ||
          (project.createdAt !== undefined &&
            expiry(project.createdAt, minutes) > now),
      )
  }

  /** Whole minutes until the first live app reaches its lifetime, if apps have one. */
  nextFree(now = new Date()) {
    const minutes = this.place.lifetimeMinutes
    const made = this.live(now).flatMap((p) =>
      p.createdAt ? [p.createdAt] : [],
    )
    if (!minutes || !made.length) return undefined
    return Math.min(...made.map((at) => minutesLeft(at, minutes, now)))
  }

  /** Delete every app past its lifetime, with each sandbox and snapshot it made, and any sandbox
   * of this builder's that no app holds any more. A deletion that fails is tried on the next
   * sweep; the sandboxes' own TTL ends them meanwhile. */
  async sweep(now = new Date()) {
    if (!this.place.lifetimeMinutes || this.#sweeping) return
    this.#sweeping = true
    try {
      const alive = new Set(this.live(now).map((project) => project.id))
      for (const project of this.store.all())
        if (!alive.has(project.id) && !this.#busy.has(project.id)) {
          this.emit(project.id, {
            type: 'error',
            message: 'This app reached the end of its time and was deleted.',
          })
          this.store.delete(project.id)
        }
      // An app can be made while this waits: whose a sandbox is, is asked again just before each
      // deletion, never taken from before a wait.
      const kept = (owner: string) =>
        this.#making.has(owner) ||
        this.live(new Date()).some((project) => project.id === owner)
      for (const box of await this.hb.sandboxes()) {
        const owner = box.toJSON().labels?.[this.label]
        if (!owner || kept(owner)) continue
        try {
          for (const snapshot of await box.snapshots()) {
            if (kept(owner)) break
            await snapshot.delete()
          }
          if (!kept(owner)) await box.delete()
        } catch {}
      }
    } finally {
      this.#sweeping = false
    }
  }
  #sweeping = false

  /** Sleep now, as idling would; opening the preview wakes it. */
  async sleep(id: string) {
    const box = await this.hb.sandbox(this.get(id).sandbox, { wake: false })
    if (box.state === 'running') await box.sleep()
    return box.state
  }
}

/** The agents installed in `from`, now in `to` too: a snapshot carries what was installed. */
function carried(agentIn: string[], from: string, to: string) {
  const here = agentIn
    .filter((each) => each.endsWith(`@${from}`))
    .map((each) => `${each.slice(0, -from.length)}${to}`)
  return [...agentIn, ...here]
}
