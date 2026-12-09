/**
 * One visitor's browser: a Durable Object that owns their Hermitbox sandbox, a Chromium made
 * from the host's browser template, and carries their page to it. When the page opens it wakes
 * the sandbox (from memory when it slept, from its files when the demo stopped it for room),
 * opens Chromium's DevTools socket and hands it to a session (session.ts). When the page closes,
 * or sits untouched, the sandbox goes to sleep with its memory, so the next visit finds every tab
 * as it was. It is deleted `limits.lifetimeMs` after its last use, and at its maximum age.
 *
 * Not for: the caps across visitors (gate.ts), the routes (worker.ts), or what happens inside the
 * browser while it is shown (session.ts).
 */
import { DurableObject } from 'cloudflare:workers'
import { MINUTE_MS, SECOND_MS } from '../../../control/src/durations.ts'
import type { Gate } from './gate.ts'
import {
  type DevtoolsUrl,
  HermitboxApi,
  HermitboxFailure,
} from './hermitbox.ts'
import { readView, type View } from './input.ts'
import { bounds, limits, RENEW_STEP_MS, TEMPLATE } from './limits.ts'
import { Session, type Tab } from './session.ts'

/** What the object reads of the Worker's bindings (`env.ts` has them all). */
type BrowserEnv = {
  GATE: DurableObjectNamespace<Gate>
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  BROWSER_UNITS?: string
}

/** What the browser keeps about itself. */
type Info = {
  id: string
  name: string
  createdAt: number
  /** When it is deleted unless used. */
  expiresAt: number
  /** When it is deleted however often it is used. */
  maxAt: number
  usedAt: number
  /** Its sandbox, once made. */
  sandbox?: string
}

export type State = Pick<Info, 'name' | 'createdAt' | 'expiresAt' | 'maxAt'>

/** How the page's browser came to be running: made now, already awake, resumed with its memory,
 * or started again from its files. */
export type How = 'made' | 'awake' | 'memory' | 'files'

/** What the page is told when its socket closes, besides a normal close. */
export const CLOSE = {
  idle: 4000,
  replaced: 4001,
  gone: 4004,
  failed: 4011,
} as const

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export class Browser extends DurableObject<BrowserEnv> {
  readonly #api: HermitboxApi
  #page: WebSocket | null = null
  #session: Session | null = null
  #lastInput = 0
  /** When to sleep, once no page shows it; 0 while a page does or once it sleeps. */
  #sleepAt = 0
  /** The last DevTools address, kept in memory alone. */
  #devtoolsUrl: (DevtoolsUrl & { sandbox: string }) | null = null
  /** Lifecycle steps run one at a time, in the order asked. */
  #queue: Promise<unknown> = Promise.resolve()

  constructor(ctx: DurableObjectState, env: BrowserEnv) {
    super(ctx, env)
    this.#api = new HermitboxApi({
      url: env.HERMITBOX_API_URL,
      key: env.HERMITBOX_API_KEY,
    })
  }

  #gate() {
    return this.env.GATE.get(this.env.GATE.idFromName('gate'))
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work)
    this.#queue = next.catch(() => undefined)
    return next
  }

  #info() {
    return this.ctx.storage.get<Info>('info')
  }

  /** Makes the browser and its deadlines; the Worker calls it once, after the gate admitted it. */
  async create(made: Omit<Info, 'usedAt' | 'sandbox'>): Promise<void> {
    if (await this.#info()) throw new Error('this browser exists')
    await this.ctx.storage.put<Info>('info', {
      ...made,
      usedAt: made.createdAt,
    })
    await this.#schedule()
  }

  async state(): Promise<State | null> {
    const info = await this.#info()
    return info
      ? {
          name: info.name,
          createdAt: info.createdAt,
          expiresAt: info.expiresAt,
          maxAt: info.maxAt,
        }
      : null
  }

  /** The gate needs this browser's memory: it stops, keeping its files, unless a page shows it. */
  evict(): Promise<void> {
    return this.#serial(async () => {
      const info = await this.#info()
      if (this.#page || !info?.sandbox) return
      this.#session?.close()
      this.#session = null
      this.#sleepAt = 0
      await this.#api.stop(info.sandbox).catch(() => undefined)
      await this.ctx.storage.put('awake', false)
    })
  }

  /** The page's socket: `?w=&h=&s=&m=` give its screen. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket')
      return new Response('Expected a WebSocket', { status: 426 })
    const info = await this.#info()
    const query = new URL(request.url).searchParams
    const view = readView({
      w: Number(query.get('w')),
      h: Number(query.get('h')),
      s: Number(query.get('s')),
      m: query.get('m') === '1',
    })
    if (!info || !view) return new Response('no such browser', { status: 404 })
    const [client, server] = Object.values(new WebSocketPair())
    server.accept()
    this.#attach(server, view)
    return new Response(null, { status: 101, webSocket: client })
  }

  #attach(page: WebSocket, view: View) {
    const old = this.#page
    this.#page = page
    this.#sleepAt = 0
    this.#lastInput = Date.now()
    if (old) {
      this.#tell(old, {
        t: 'note',
        text: 'Your browser opened in another tab.',
      })
      old.close(CLOSE.replaced, 'opened elsewhere')
    }
    page.addEventListener('message', (message) => {
      if (page !== this.#page || typeof message.data !== 'string') return
      this.#lastInput = Date.now()
      void this.#session?.message(message.data)
    })
    const left = () => {
      if (page !== this.#page) return
      this.#page = null
      this.#sleepAt = Date.now() + limits.sleepAfterMs
      void this.#schedule()
    }
    page.addEventListener('close', left)
    page.addEventListener('error', left)
    void this.#serial(() => this.#show(page, view)).catch((error: Error) => {
      if (page !== this.#page) return
      const busy = error instanceof Busy
      this.#tell(page, {
        t: busy ? 'busy' : 'failed',
        text: busy
          ? error.message
          : `Your browser could not start: ${error.message}`,
      })
      page.close(busy ? CLOSE.idle : CLOSE.failed, 'not started')
    })
  }

  /** Brings the sandbox up and shows it on `page`, timing it. */
  async #show(page: WebSocket, view: View) {
    const started = Date.now()
    const info = await this.#info()
    if (!info) throw new Error('it no longer exists')
    if (this.#session && !this.#session.closed) {
      await this.#use(info)
      return this.#present(page, view, 'awake', started, [])
    }
    this.#tell(page, { t: 'status', text: info.sandbox ? 'waking' : 'making' })
    const how = await this.#wake(info)
    const tabs = (await this.ctx.storage.get<{ tabs: Tab[]; active: string }>(
      'tabs',
    )) ?? {
      tabs: [],
      active: '',
    }
    await this.#present(
      page,
      view,
      how,
      started,
      how === 'files' ? tabs.tabs : [],
      tabs.active,
    )
  }

  async #present(
    page: WebSocket,
    view: View,
    how: How,
    started: number,
    reopen: Tab[],
    active = '',
  ) {
    if (page !== this.#page) return
    // Before the first frame, so the page can say how its browser came back.
    this.#tell(page, { t: 'ready', how, ms: Date.now() - started })
    // Kept in storage, so an alarm after this object restarts still puts it to sleep.
    await this.ctx.storage.put('awake', true)
    if (!this.#session || this.#session.closed) {
      const info = (await this.#info()) as Info
      const socket = await this.#devtools(info.sandbox as string)
      this.#session = new Session(
        socket,
        view,
        (text) => this.#send(text),
        (tabs, front) =>
          void this.ctx.storage.put('tabs', { tabs, active: front }),
        () => this.#lost(),
      )
      await this.#session.open(reopen, active)
    } else await this.#session.resume(view)
    void this.#schedule()
  }

  /** Runs the sandbox: made on the first visit, woken or started on the next ones. */
  async #wake(info: Info): Promise<How> {
    const gate = this.#gate()
    if (!info.sandbox) {
      const made = await this.#api.make({
        template: TEMPLATE,
        units: bounds(this.env).units,
        ttl: Math.ceil((info.maxAt - Date.now()) / SECOND_MS),
        // A host that would stop it on sleep, losing its tabs, refuses instead.
        require: ['memory-sleep'],
        labels: { demo: 'browser', browser: info.name },
      })
      await this.#use({ ...info, sandbox: made.id })
      return 'made'
    }
    const room = await gate.room(info.id, Date.now())
    if (!room.ok) throw new Busy(room.reason)
    await this.#use(info)
    const deadline = Date.now() + limits.readyMs
    for (;;) {
      const sandbox = await this.#api.get(info.sandbox)
      if (!sandbox) throw new Error('its sandbox is gone')
      if (sandbox.state === 'running') return 'awake'
      if (sandbox.state === 'sleeping') {
        const woke = await this.#api.wake(info.sandbox)
        return woke.tier === 'resumed' ? 'memory' : 'files'
      }
      if (sandbox.state === 'stopped') {
        await this.#api.start(info.sandbox)
        return 'files'
      }
      if (sandbox.state === 'failed' || Date.now() > deadline)
        throw new Error(`its sandbox is ${sandbox.state}`)
      await pause(250)
    }
  }

  /** Chromium's DevTools socket. The last address is tried first: after a wake from memory the
   * same Chromium answers it, which saves three round trips to the host. Otherwise a new one is
   * asked for; a sandbox that has just started takes a moment to serve it. */
  async #devtools(sandbox: string): Promise<WebSocket> {
    const known = this.#devtoolsUrl
    if (
      known &&
      known.sandbox === sandbox &&
      known.expiresAt * SECOND_MS > Date.now() + MINUTE_MS
    ) {
      const socket = await this.#api.devtools(known.url).catch(() => null)
      if (socket) return socket
    }
    this.#devtoolsUrl = null
    const deadline = Date.now() + limits.readyMs
    for (;;) {
      try {
        const found = await this.#api.devtoolsUrl(sandbox)
        const socket = await this.#api.devtools(found.url)
        this.#devtoolsUrl = { ...found, sandbox }
        return socket
      } catch (error) {
        if (Date.now() > deadline) throw error
        await pause(300)
      }
    }
  }

  /** The DevTools socket closed under a page: the page is told, and reconnects. */
  #lost() {
    this.#session = null
    const page = this.#page
    if (page) page.close(CLOSE.failed, 'the browser connection closed')
  }

  /** Records a use: the sandbox, and a deadline a day from now, moved at most once a minute. */
  async #use(info: Info) {
    const now = Date.now()
    const expiresAt = Math.min(now + limits.lifetimeMs, info.maxAt)
    await this.ctx.storage.put<Info>('info', {
      ...info,
      usedAt: now,
      expiresAt:
        expiresAt - info.expiresAt > RENEW_STEP_MS ? expiresAt : info.expiresAt,
    })
  }

  /** Puts the sandbox to sleep with its memory, as the visitor left it. */
  async #sleep() {
    const info = await this.#info()
    if (!info?.sandbox || this.#page) return
    this.#session?.close()
    this.#session = null
    const slept = await this.#api.sleep(info.sandbox).catch((error: Error) => {
      if (error instanceof HermitboxFailure && error.status === 404) return null
      throw error
    })
    await this.ctx.storage.put('awake', false)
    const gate = this.#gate()
    if (slept?.tier === 'suspended') await gate.asleep(info.id, Date.now())
    else await gate.stopped(info.id)
    await this.#use(info)
  }

  async #delete() {
    const info = await this.#info()
    this.#page?.close(CLOSE.gone, 'deleted')
    this.#session?.close()
    if (info?.sandbox) await this.#api.delete(info.sandbox)
    if (info) await this.#gate().gone(info.id)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  /** One alarm for the next of: the sleep after the page left, the sleep of a page left
   * untouched, and the deletion. */
  async #schedule() {
    const info = await this.#info()
    if (!info) return
    const times = [info.expiresAt]
    if (this.#page) times.push(this.#lastInput + limits.idleMs)
    else if (this.#sleepAt) times.push(this.#sleepAt)
    // Awake with no page and no sleep planned: this object restarted since the page left.
    else if (await this.ctx.storage.get<boolean>('awake'))
      times.push(Date.now())
    await this.ctx.storage.setAlarm(Math.min(...times))
  }

  async alarm() {
    const info = await this.#info()
    if (!info) return this.ctx.storage.deleteAll()
    const now = Date.now()
    if (info.expiresAt <= now) return this.#serial(() => this.#delete())
    const page = this.#page
    if (page && this.#lastInput + limits.idleMs <= now) {
      this.#tell(page, { t: 'asleep' })
      this.#page = null
      page.close(CLOSE.idle, 'idle')
      await this.#serial(() => this.#sleep())
    } else if (
      !page &&
      (this.#sleepAt
        ? this.#sleepAt <= now
        : await this.ctx.storage.get<boolean>('awake'))
    ) {
      this.#sleepAt = 0
      await this.#serial(() => this.#sleep())
    }
    await this.#schedule()
  }

  #send(text: string) {
    try {
      this.#page?.send(text)
    } catch {
      // The page is going; its close listener cleans up.
    }
  }

  #tell(page: WebSocket, message: Record<string, unknown>) {
    try {
      page.send(JSON.stringify(message))
    } catch {
      // Closed already.
    }
  }
}

/** The gate had no memory for this browser: every browser in memory is in use. */
class Busy extends Error {}
