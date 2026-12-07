/**
 * One visitor's Linux machine: a Durable Object that runs unkernel.
 *
 * The machine's disk is rows in the object's SQLite database (disk.ts). When
 * nobody has typed for a while, the kernel is snapshotted into the same
 * database (snapshot.ts) and stopped; with no kernel and only hibernatable
 * WebSockets left, Cloudflare can evict the object from memory, and an idle
 * machine costs only its stored rows. The next keystroke wakes the object,
 * which restores the snapshot and hands the key to the shell that was there.
 *
 * It is not a general sandbox host: the guest has no network, one CPU and a
 * fixed memory and disk, and the whole machine is deleted when it expires.
 */
import { DurableObject } from 'cloudflare:workers'
import { bundledBoot, createKernel, readKwsparse } from 'unkernel/web'
import { SECOND_MS } from '../../../control/src/durations.ts'
// wrangler bundles a .wasm import as a compiled module; it does not follow package exports.
import kernelModule from '../node_modules/unkernel/dist/unkernel.wasm'
import { type BrowserEnv, fetchPage, type Page } from './browser.ts'
import { type Facts, hbx } from './commands.ts'
import { CHUNK, createDiskTables, SqlDisk, seedDisk } from './disk.ts'
import { initramfs } from './guest.ts'
import type { Gate } from './gate.ts'
import { limits, RENEW_STEP_MS } from './limits.ts'
import {
  createSnapshotTables,
  dropSnapshot,
  loadSnapshot,
  saveSnapshot,
} from './snapshot.ts'

type Kernel = Awaited<ReturnType<typeof createKernel>>

/** The kernel's own initramfs, with the box's files appended (guest.ts). */
function bootImage(name: string): Uint8Array {
  const bundled = bundledBoot(kernelModule).initrd
  if (bundled === undefined) throw new Error('the kernel carries no initramfs')
  return initramfs(bundled, name)
}
type State = 'new' | 'asleep' | 'waking' | 'awake' | 'sleeping'

/** The line editor's question to the terminal: it ends every prompt it draws. */
const ASK = '\u001b[6n'

/**
 * Gets a fresh boot's shell past its first line before anyone types.
 *
 * On Cloudflare the console's line discipline is still in cooked mode for
 * the base shell's first read, after the shell has drawn its prompt and set
 * the terminal raw (seen: Ctrl-A echoed as ^A, the line echoed twice); every
 * later read is raw. So at the first prompt this sends an empty line, and
 * the console shows nothing until the second prompt. If the second prompt
 * never comes, whatever was held is shown after a few seconds anyway.
 */
class FirstLine {
  #vm: Kernel
  #held = ''
  #entered = false
  #done = false
  #decoder = new TextDecoder()

  constructor(vm: Kernel) {
    this.#vm = vm
    setTimeout(() => {
      this.#done = true
    }, 3000)
  }

  /** The bytes to show now (none while the first line is being skipped). */
  take(bytes: Uint8Array): Uint8Array {
    if (this.#done && !this.#held) return bytes
    this.#held += this.#decoder.decode(bytes, { stream: true })
    if (!this.#entered && this.#held.includes(ASK)) {
      this.#entered = true
      this.#held = ''
      this.#vm.write(new TextEncoder().encode('\r'))
      return new Uint8Array(0)
    }
    if (this.#entered && this.#held.includes(ASK)) {
      // From the start of the second prompt's line.
      const text = this.#held.slice(this.#held.lastIndexOf('\n') + 1)
      this.#held = ''
      this.#done = true
      return new TextEncoder().encode(text)
    }
    if (this.#done) {
      const text = this.#held
      this.#held = ''
      return new TextEncoder().encode(text)
    }
    return new Uint8Array(0)
  }
}

/** Console output kept for a tab that connects later, in bytes. */
const SCROLLBACK = 32 * 1024
/** How soon a sleep put off by a running `hbx browse` tries again. */
const RETRY_SLEEP_MS = SECOND_MS

/** The binding a box tells when it is deleted (`env.ts` has them all). */
type GateEnv = { GATE: DurableObjectNamespace<Gate> }

export class Box extends DurableObject<object> {
  #vm: Kernel | null = null
  #state: State = 'new'
  #busy: Promise<void> | null = null
  #idle: ReturnType<typeof setTimeout> | undefined
  /** `hbx` calls waiting on the network now; the machine doesn't sleep under them. */
  #hostCalls = 0
  /** Cancels those calls when the box's awake time runs out. */
  #hostAbort = new AbortController()
  /** When the running kernel woke, for the box's budget of awake time. */
  #awakeSince = 0
  #scrollback = new Uint8Array(0)
  /** Console bytes sent since the machine was made; the scrollback ends here. */
  #outBytes = 0
  /** True once this instance has put the machine to sleep: a wake without it came after an eviction. */
  #sleptHere = false
  /** Set when the deadline starts the teardown: no wake or sleep begins after it. */
  #expired = false
  /** Whether create() ran: its tables exist. */
  #made: boolean

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    // Only read here: a request for an id nobody made must leave no storage.
    // A box is made once create() stored its deadline. The table alone isn't
    // enough: earlier builds made it for any id that was asked for.
    const sql = ctx.storage.sql
    const table = sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
      )
      .toArray()
    this.#made = table.length > 0 && this.#meta('expiresAt') !== undefined
    if (!this.#made) return
    const saved = this.#meta('scrollback')
    if (saved instanceof ArrayBuffer) this.#scrollback = new Uint8Array(saved)
    this.#outBytes = Number(this.#meta('outBytes') ?? this.#scrollback.length)
    if (this.#meta('snapshot') !== undefined) this.#state = 'asleep'
  }

  /** Makes the machine: its disk from the kernel's template, and its deadline. */
  async create(made: {
    id: string
    name: string
    createdAt: number
    /** When it is deleted unless it is used: `limits.lifetimeMs` from now. */
    expiresAt: number
    /** When it is deleted however often it is used: its maximum age. */
    maxAt: number
  }): Promise<void> {
    if (this.#made) throw new Error('this box exists')
    const sql = this.ctx.storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v)')
    createDiskTables(sql)
    createSnapshotTables(sql)
    const template = bundledBoot(kernelModule).datadisk
    if (template === undefined)
      throw new Error('the kernel carries no data disk')
    seedDisk(this.ctx.storage.sql, await readKwsparse(template))
    this.#setMeta('id', made.id)
    this.#setMeta('name', made.name)
    this.#setMeta('createdAt', made.createdAt)
    this.#setMeta('usedAt', made.createdAt)
    this.#setMeta('maxAt', made.maxAt)
    this.#setMeta('expiresAt', made.expiresAt)
    this.#made = true
    await this.ctx.storage.setAlarm(made.expiresAt)
  }

  /** A use: the visitor opened or typed in the machine. Its deadline moves to
   * `limits.lifetimeMs` from now, or to its maximum age if sooner, once the
   * last use is `RENEW_STEP_MS` old. */
  async #used(): Promise<void> {
    if (!this.#made || this.#expired) return
    const now = Date.now()
    if (now - Number(this.#meta('usedAt') ?? 0) < RENEW_STEP_MS) return
    const maxAt = Number(this.#meta('maxAt') ?? this.#meta('expiresAt'))
    const expiresAt = Math.min(now + limits.lifetimeMs, maxAt)
    this.#setMeta('usedAt', now)
    if (expiresAt <= Number(this.#meta('expiresAt'))) return
    this.#setMeta('expiresAt', expiresAt)
    await this.ctx.storage.setAlarm(expiresAt)
    // Every open page shows the new deadline.
    this.#broadcast(this.#stateMessage())
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#made) {
      return new Response('no such box', { status: 404 })
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      // The page asks this before it connects, to say what it found.
      return new Response(this.#stateMessage(), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      })
    }
    await this.#used()
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.ctx.acceptWebSocket(server)
    // hello: the first message; scrollback: a frame of earlier output follows.
    const scrollback = this.#scrollback.length > 0
    server.send(
      this.#stateMessage({ hello: true, scrollback, outEnd: this.#outBytes }),
    )
    if (scrollback) server.send(this.#scrollback)
    if (this.#state === 'new') void this.#wake()
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof message !== 'string') {
      if (message.byteLength > limits.inputBytes) return
      await this.#used()
      // A sleep queued behind this wake can take the kernel before this
      // handler resumes; wake again until the key is written, so a keystroke
      // always ends with the box awake.
      for (let tries = 0; tries < 3 && !this.#expired; tries++) {
        await this.#wake()
        const vm = this.#vm
        if (vm) {
          vm.write(new Uint8Array(message))
          this.#armIdle(limits.idleMs)
          return
        }
        if (this.#awakeLeft() <= 0) return
      }
      return
    }
    let command: { t?: string; cols?: number; rows?: number; ms?: number }
    try {
      command = JSON.parse(message)
    } catch {
      return
    }
    if (command.t === 'sleep') await this.#sleep()
    else if (command.t === 'resize') {
      const cols = Math.min(Math.max(Number(command.cols) | 0, 20), 300)
      const rows = Math.min(Math.max(Number(command.rows) | 0, 5), 100)
      this.#setMeta('size', `${cols}x${rows}`)
      this.#vm?.resize(cols, rows)
    } else if (command.t === 'timing') {
      // The page's measure of its last wake, keystroke to shell, for hbx stats.
      const ms = Math.round(Number(command.ms))
      if (ms > 0 && ms < 60_000) this.#setMeta('lastWakeMs', ms)
    } else if (command.t === 'state') ws.send(this.#stateMessage())
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    ws.close(code === 1006 || code === 1005 ? 1000 : code, 'closed')
    if (this.ctx.getWebSockets().length === 0) this.#armIdle(limits.unwatchedMs)
  }

  /** The deadline: the machine and everything it stored are deleted. */
  async alarm(): Promise<void> {
    // A use moved the deadline after this alarm was due.
    const expiresAt = Number(this.#meta('expiresAt') ?? 0)
    if (Date.now() < expiresAt) {
      await this.ctx.storage.setAlarm(expiresAt)
      return
    }
    // From here no use renews it: the deadline has passed, whatever arrives
    // while the gate is told.
    this.#expired = true
    // The gate counts it as alive until told; a failure here has the alarm
    // tried again, before anything is deleted.
    const id = this.#meta('id')
    if (typeof id === 'string')
      await (this.env as GateEnv).GATE.get(
        (this.env as GateEnv).GATE.idFromName('gate'),
      ).gone(id)
    clearTimeout(this.#idle)
    // A wake or sleep in flight finishes first, so its kernel is stopped here.
    while (this.#busy) await this.#busy.catch(() => {})
    const vm = this.#vm
    this.#vm = null
    if (vm) await vm.stop()
    for (const ws of this.ctx.getWebSockets()) {
      ws.send(JSON.stringify({ t: 'gone' }))
      ws.close(4000, 'this box expired')
    }
    this.#made = false
    await this.ctx.storage.deleteAll()
  }

  #meta(key: string): unknown {
    const row = this.ctx.storage.sql
      .exec('SELECT v FROM meta WHERE k = ?', key)
      .toArray()[0]
    return row?.v
  }

  #setMeta(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO meta VALUES (?, ?)',
      key,
      value,
    )
  }

  #disk(): SqlDisk {
    return new SqlDisk(this.ctx.storage.sql, limits.diskBytes / CHUNK, 'box')
  }

  #stateMessage(extra: Record<string, unknown> = {}): string {
    const disk = this.#disk()
    return JSON.stringify({
      t: 'state',
      state: this.#state,
      expiresAt: this.#meta('expiresAt'),
      diskBytes: disk.used() * CHUNK,
      diskQuota: limits.diskBytes,
      memoryMiB: limits.memoryMiB,
      snapshotBytes: this.#meta('snapshot') ?? 0,
      awakeLeftMs: Math.max(0, this.#awakeLeft()),
      awakeMs: limits.awakeMs,
      idleMs: limits.idleMs,
      name: this.#meta('name'),
      createdAt: this.#meta('createdAt'),
      sleptAt: this.#meta('sleptAt'),
      wakes: Number(this.#meta('wakes') ?? 0),
      evictedWakes: Number(this.#meta('evictedWakes') ?? 0),
      ...extra,
    })
  }

  #broadcast(message: string | Uint8Array): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message)
      } catch {
        // A socket that is closing; its close handler cleans up.
      }
    }
  }

  #keep(bytes: Uint8Array): void {
    this.#outBytes += bytes.length
    const joined = new Uint8Array(this.#scrollback.length + bytes.length)
    joined.set(this.#scrollback)
    joined.set(bytes, this.#scrollback.length)
    this.#scrollback = joined.subarray(Math.max(0, joined.length - SCROLLBACK))
  }

  /** Sleeps after `ms`, or sooner when the box's awake time runs out. */
  #armIdle(ms: number): void {
    clearTimeout(this.#idle)
    const left = Math.max(0, this.#awakeLeft())
    this.#idle = setTimeout(() => void this.#sleep(), Math.min(ms, left))
  }

  /** A page for `hbx browse` and `hbx shot`, within this box's page budget. */
  async #browse(
    url: string,
    screenshot: boolean,
    signal: AbortSignal,
  ): Promise<Page> {
    const used = Number(this.#meta('pages') ?? 0)
    if (used >= limits.pagesPerBox)
      return {
        kind: 'error',
        message: `this box has fetched its ${limits.pagesPerBox} pages`,
      }
    // Counted before the fetch: a page that fails still used the browser.
    this.#setMeta('pages', used + 1)
    this.#hostCalls++
    try {
      return await fetchPage(this.env as BrowserEnv, url, screenshot, {
        timeoutMs: limits.browseTimeoutMs,
        signal: AbortSignal.any([signal, this.#hostAbort.signal]),
      })
    } finally {
      this.#hostCalls--
    }
  }

  /** What `hbx` reports, read when it runs. */
  #facts(): Facts {
    const n = (key: string) => Number(this.#meta(key) ?? 0)
    return {
      name: String(this.#meta('name') ?? 'box'),
      createdAt: n('createdAt'),
      expiresAt: n('expiresAt'),
      awakeUsedMs: limits.awakeMs - Math.max(0, this.#awakeLeft()),
      awakeMs: limits.awakeMs,
      memoryMiB: limits.memoryMiB,
      diskBytes: this.#disk().used() * CHUNK,
      diskQuota: limits.diskBytes,
      snapshotBytes: n('snapshot'),
      wakes: n('wakes'),
      evictedWakes: n('evictedWakes'),
      lastWakeMs: n('lastWakeMs'),
      lastWakeHow: String(this.#meta('lastWakeHow') ?? ''),
    }
  }

  /** Awake time the box has left, counting the kernel running now. */
  #awakeLeft(): number {
    const spent = Number(this.#meta('awakeMs') ?? 0)
    const now = this.#vm ? Date.now() - this.#awakeSince : 0
    return limits.awakeMs - spent - now
  }

  /** Adds the running kernel's time to what the box has spent awake. */
  #account(): void {
    const spent = Number(this.#meta('awakeMs') ?? 0)
    this.#setMeta('awakeMs', spent + Date.now() - this.#awakeSince)
  }

  /** Boots the machine, or restores it from its snapshot; one at a time. */
  async #wake(): Promise<void> {
    while (this.#busy) await this.#busy
    if (this.#vm || this.#expired) return
    if (this.#awakeLeft() <= 0) {
      this.#broadcast(
        this.#stateMessage({
          note: 'This box has used its minutes awake; make a new one to go on.',
        }),
      )
      return
    }
    const run = this.#doWake()
    this.#busy = run
    try {
      await run
    } finally {
      this.#busy = null
    }
  }

  async #doWake(): Promise<void> {
    const evicted = this.#state === 'asleep' && !this.#sleptHere
    this.#state = 'waking'
    this.#broadcast(this.#stateMessage())
    const disk = this.#disk()
    const commands = {
      hbx: hbx(
        () => this.#facts(),
        () => void this.#sleep(),
        (url, screenshot, signal) => this.#browse(url, screenshot, signal),
      ),
    }
    const options = {
      kernel: kernelModule,
      jit: false,
      disks: [disk],
      commands,
    }
    const snapshot = loadSnapshot(this.ctx.storage.sql)
    let vm: Kernel | null = null
    let how = 'booted'
    if (snapshot) {
      try {
        vm = await createKernel({ ...options, restore: snapshot })
        how = 'restored'
      } catch (error) {
        console.warn('restore failed', String(error))
        this.#keep(
          new TextEncoder().encode(
            `\r\n[restore failed: ${error}; booting]\r\n`,
          ),
        )
      }
    }
    vm ??= await createKernel({
      ...options,
      memoryMiB: limits.memoryMiB,
      initrd: bootImage(String(this.#meta('name') ?? 'box')),
      // The bundled command line, quiet: the kernel's boot log stays off the terminal.
      cmdline: 'console=hvc0 rdinit=/init quiet loglevel=3',
    })
    this.#vm = vm
    const prime = how === 'booted' ? new FirstLine(vm) : null
    vm.onOutput((bytes: Uint8Array) => {
      const shown = prime ? prime.take(bytes) : bytes
      if (shown.length === 0) return
      this.#keep(shown)
      this.#broadcast(shown)
    })
    void vm.exited.then(() => {
      if (this.#vm !== vm) return
      this.#account()
      this.#vm = null
      this.#state = 'new'
      this.ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'snapshot'")
      dropSnapshot(this.ctx.storage.sql)
      this.#broadcast(this.#stateMessage({ note: 'the machine powered off' }))
    })
    const size = String(this.#meta('size') ?? '')
    const [cols, rows] = size.split('x').map(Number)
    if (cols && rows) vm.resize(cols, rows)
    if (how === 'restored') {
      this.#setMeta('wakes', Number(this.#meta('wakes') ?? 0) + 1)
      if (evicted) {
        this.#setMeta(
          'evictedWakes',
          Number(this.#meta('evictedWakes') ?? 0) + 1,
        )
      }
    }
    this.#setMeta(
      'lastWakeHow',
      how === 'restored'
        ? `restored from snapshot${evicted ? ', object had left memory' : ''}`
        : 'booted',
    )
    this.#awakeSince = Date.now()
    this.#state = 'awake'
    this.#broadcast(this.#stateMessage({ how, evicted }))
    this.#armIdle(limits.idleMs)
  }

  /** Snapshots the machine into SQLite and stops the kernel. */
  async #sleep(): Promise<void> {
    while (this.#busy) await this.#busy
    const vm = this.#vm
    if (!vm || this.#expired) return
    // Not while `hbx browse` waits on the network: the guest process in it
    // can't reach the snapshot's resting point, and the sleep would hang.
    // It tries again a second after; the command ends within its timeout.
    if (this.#hostCalls > 0) {
      // Out of awake time: the calls are cancelled, not waited for, so the
      // kernel doesn't run past its budget; they end within moments.
      if (this.#awakeLeft() <= 0) {
        this.#hostAbort.abort()
        this.#hostAbort = new AbortController()
      }
      clearTimeout(this.#idle)
      this.#idle = setTimeout(() => void this.#sleep(), RETRY_SLEEP_MS)
      return
    }
    clearTimeout(this.#idle)
    const run = (async () => {
      this.#state = 'sleeping'
      this.#broadcast(this.#stateMessage())
      const sql = this.ctx.storage.sql
      let stored = 0
      this.#vm = null
      try {
        await vm.snapshot({
          stop: true,
          commit: (snapshot) => {
            stored = saveSnapshot(sql, snapshot)
          },
        })
      } catch (error) {
        // unkernel gives the kernel up only once commit has stored the
        // snapshot, so a failed save leaves it running: keep using it.
        sql.exec("DELETE FROM meta WHERE k = 'snapshot'")
        dropSnapshot(sql)
        // #vm is null here, so count this run's time explicitly.
        const spent = Number(this.#meta('awakeMs') ?? 0)
        if (spent + Date.now() - this.#awakeSince >= limits.awakeMs) {
          // Out of awake time: no retry; the kernel stops without a snapshot.
          this.#account()
          await vm.stop()
          this.#state = 'new'
          this.#broadcast(
            this.#stateMessage({
              note: `The box could not sleep (${error}) and is out of awake time; it stopped.`,
            }),
          )
          return
        }
        this.#vm = vm
        this.#state = 'awake'
        this.#broadcast(
          this.#stateMessage({ note: `The box could not sleep: ${error}` }),
        )
        this.#armIdle(limits.idleMs)
        return
      }
      this.#account()
      this.#setMeta('snapshot', stored)
      this.#setMeta('scrollback', this.#scrollback)
      this.#setMeta('outBytes', this.#outBytes)
      this.#setMeta('sleptAt', Date.now())
      this.#sleptHere = true
      this.#state = 'asleep'
      this.#broadcast(this.#stateMessage({ slept: true }))
    })()
    this.#busy = run
    try {
      await run
    } finally {
      this.#busy = null
    }
  }
}
