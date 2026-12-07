/**
 * The agent: a Cloudflare Agent (the agents SDK) on Workers AI whose tools
 * drive its own Linux, kept in the same Durable Object (linux/linux.ts).
 *
 * A visitor's page talks to it over one hibernatable WebSocket: it sends a
 * message, and the agent streams back its words, each tool call and result,
 * and every time its Linux boots, wakes or sleeps. The Linux sleeps into
 * SQLite `limits.idleMs` after the last tool call; the object can then be
 * evicted, and the next tool call wakes the Linux where it was, processes
 * and all. Times are measured by the page: a Worker's clock stands still
 * while it computes.
 *
 * Not for the page, the gate or making agents (worker.ts, gate.ts).
 */
import { Agent, type Connection, type WSMessage } from 'agents'
import { generateText, type ModelMessage, stepCountIs } from 'ai'
import { createWorkersAI } from 'workers-ai-provider'
import kernelModule from '../node_modules/unkernel/dist/unkernel.wasm'
import type { Gate } from './gate.ts'
import { trimmed } from './history.ts'
import { limits, RENEW_STEP_MS } from './limits.ts'
import { Linux, type Wake } from './linux/linux.ts'
import type { PointRow, PointTable } from './linux/points.ts'
import {
  bound,
  linuxTools,
  TimedOut,
  watched,
  within,
} from './tools.ts'

/**
 * A model on Workers AI that calls tools with well-formed input (compared on
 * Cloudflare, 2026-12-06, with the same tool and prompt).
 */
const MODEL = '@cf/zai-org/glm-4.7-flash'

/** How much of a tool's input or output the page is shown. */
const SHOWN = 2048

const SYSTEM = `You are an agent with your own Linux machine. It runs Linux 7.3.4
with busybox (sh, ls, cat, grep, sed, awk, ps, top, free, df and the rest), on
one emulated aarch64 CPU, with ${limits.memoryMiB} MiB of memory and no network.
/data is its disk; everything else lives in its memory. It sleeps when you
stop using it and wakes on your next tool call with its files, memory and
running processes as they were.

Use your tools to act on it: sandbox_run takes an argument vector, so a shell
command is ["sh", "-c", "..."]; a process you start in the background with &
keeps running across sleeps. Answer briefly and plainly, and say what you ran.`

interface AgentEnv {
  AI: Ai
  GATE: DurableObjectNamespace<Gate>
}

/** What the page is sent, and kept for a page that comes later. */
type Event =
  | { t: 'you'; text: string }
  | { t: 'text'; text: string }
  | { t: 'call'; id: string; name: string; input: string }
  | { t: 'result'; id: string; name: string; output: string; failed: boolean }
  | {
      t: 'linux'
      how: Wake['how']
      evicted: boolean
      snapshotBytes: number
    }
  | { t: 'slept'; bytes: number; idle: boolean }
  | { t: 'retried'; seconds: number }
  | { t: 'done'; turnsLeft: number }
  | { t: 'error'; message: string }
  | { t: 'forked'; from: string }
  | { t: 'fork'; to: string; ms?: number }

/**
 * What a fork copies from its parent, besides the Linux's rows. The
 * conversation and the page's log go as JSON, as they are stored.
 */
export interface ForkSource {
  name: string
  turns: number
  history: string
  log: string
}

/** A new agent or fork, as the Worker makes it (`limits.deadlines`). */
export interface Made {
  id: string
  name: string
  createdAt: number
  /** When it is deleted unless it is used. */
  expiresAt: number
  /** When it is deleted however often it is used: its maximum age. */
  maxAt: number
}

export interface Status {
  name: string
  createdAt: number
  expiresAt: number
  state: Linux['state']
  turnsLeft: number
  memoryMiB: number
  idleMs: number
  snapshotBytes: number
}

function show(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const shown = bound(text ?? '', SHOWN)
  return shown.truncated ? `${shown.text}…` : shown.text
}

/** The AI binding with every call cut after `limits.modelCallMs`, beside any signal of its own. */
function bounded(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, key, receiver) {
      if (key !== 'run') return Reflect.get(target, key, receiver)
      return (
        model: Parameters<Ai['run']>[0],
        inputs: Parameters<Ai['run']>[1],
        options?: Parameters<Ai['run']>[2] & { signal?: AbortSignal },
      ) => {
        const limit = AbortSignal.timeout(limits.modelCallMs)
        const call = target.run(model, inputs, {
          ...options,
          signal: options?.signal
            ? AbortSignal.any([options.signal, limit])
            : limit,
        } as Parameters<Ai['run']>[2])
        // Cut here as well, in case the binding doesn't heed its signal.
        const cut = new Promise<never>((_, reject) => {
          limit.addEventListener('abort', () => reject(limit.reason), {
            once: true,
          })
        })
        return Promise.race([call, cut])
      }
    },
  })
}

export class LinuxAgent extends Agent<AgentEnv> {
  static options = { sendIdentityOnConnect: false }
  #linux: Linux | undefined
  #turning = false
  /** Set while a fork copies this agent's rows: no answer or second fork meanwhile. */
  #forking = false
  /** When the Linux last woke from its snapshot in this isolate, or 0. */
  #restoredAt = 0
  /** Set once the agent is being deleted: no use renews it after. */
  #ending = false

  /** The page gets this example's messages only, not the SDK's own. */
  shouldSendProtocolMessages(): boolean {
    return false
  }

  /** Makes the agent and its Linux's disk; the Worker calls it once. */
  async create(made: Made): Promise<void> {
    if (this.#meta('expiresAt') !== undefined)
      throw new Error('this agent exists')
    this.#start(made)
    this.#setMeta('turns', 0)
    await this.#machine(made.name).create()
    await this.schedule(new Date(made.expiresAt), 'expire')
    // Stored last: an agent with a deadline is a made one.
    this.#setMeta('expiresAt', made.expiresAt)
  }

  /** What a new agent or fork stores first: who it is and its maximum age. */
  #start(made: Made): void {
    this.#setMeta('id', made.id)
    this.#setMeta('name', made.name)
    this.#setMeta('createdAt', made.createdAt)
    this.#setMeta('renewedAt', made.createdAt)
    this.#setMeta('maxAt', made.maxAt)
  }

  /**
   * A use: the page connected or sent a message. The deadline moves to
   * `limits.lifetimeMs` from now, or to the maximum age if sooner, once the
   * last move is `RENEW_STEP_MS` old. Only the stored deadline moves; the
   * scheduled expiry finds it later and schedules itself again.
   */
  #renew(): void {
    const expiresAt = this.#meta('expiresAt')
    if (typeof expiresAt !== 'number' || this.#ending) return
    const now = Date.now()
    if (now - Number(this.#meta('renewedAt') ?? 0) < RENEW_STEP_MS) return
    this.#setMeta('renewedAt', now)
    const maxAt = Number(this.#meta('maxAt') ?? expiresAt)
    const next = Math.min(now + limits.lifetimeMs, maxAt)
    if (next <= expiresAt) return
    this.#setMeta('expiresAt', next)
    // Every open page shows the new deadline; it isn't kept in the log.
    this.broadcast(JSON.stringify({ t: 'deadline', expiresAt: next }))
  }

  /**
   * An answer cut off by a reset isolate (its timers and promises go with it, its socket to the
   * page stays) is ended here, so the page that waits for it hears and can send again (L-143).
   * Its reserved steps stay counted.
   */
  onStart(): void {
    if (this.#meta('answering') !== true) return
    this.#setMeta('answering', false)
    this.#emit({
      t: 'error',
      message:
        'This answer was cut off: the agent restarted while it worked. Send the message again.',
    })
    this.#emit({
      t: 'done',
      turnsLeft: limits.turns - Number(this.#meta('turns')),
    })
  }

  status(): Status | null {
    const expiresAt = this.#meta('expiresAt')
    if (typeof expiresAt !== 'number') return null
    const linux = this.#machine()
    return {
      name: String(this.#meta('name')),
      createdAt: Number(this.#meta('createdAt')),
      expiresAt,
      state: linux.state,
      turnsLeft: limits.turns - Number(this.#meta('turns')),
      memoryMiB: limits.memoryMiB,
      idleMs: limits.idleMs,
      snapshotBytes: linux.usage().snapshotBytes,
    }
  }

  onConnect(connection: Connection): void {
    // Renewed first, so `hello` carries the deadline it moved to.
    this.#renew()
    const status = this.status()
    if (!status) {
      connection.close(4404, 'no such agent')
      return
    }
    // `busy` and the whole log let a page that reconnects mid-answer catch up.
    connection.send(
      JSON.stringify({
        t: 'hello',
        ...status,
        busy: this.#turning,
        log: this.#log(),
      }),
    )
  }

  async onMessage(connection: Connection, message: WSMessage): Promise<void> {
    if (typeof message !== 'string') return
    let text: unknown
    try {
      text = (JSON.parse(message) as { text?: unknown }).text
    } catch {
      return
    }
    if (typeof text !== 'string' || !text.trim()) return
    this.#renew()
    // Sent to this page alone and not kept (`own`); refused before any answer
    // starts, so `final` tells the page to take input again.
    const fail = (message: string) =>
      connection.send(
        JSON.stringify({ t: 'error', message, final: true, own: true }),
      )
    if (text.length > limits.promptChars)
      return fail(`Keep a message under ${limits.promptChars} characters.`)
    // A fork sends no `done`, so its refusal is final; an answer ends in one.
    if (this.#forking)
      return fail('The agent is being forked. Send it again in a moment.')
    if (this.#turning)
      return connection.send(
        JSON.stringify({
          t: 'error',
          message: 'The agent is still answering.',
          own: true,
        }),
      )
    const turns = Number(this.#meta('turns'))
    if (turns >= limits.turns)
      return fail(
        `This agent has answered its ${limits.turns} messages. Open the page with #new for another.`,
      )
    this.#turning = true
    try {
      await this.#turn(text.trim(), turns)
    } finally {
      this.#turning = false
    }
  }

  /**
   * Starts a fork: keeps the whole Linux as point `point` (it is left
   * asleep there) and gives back what the new agent copies. Refused while
   * this agent answers or another fork copies; `forkDone` ends it.
   */
  async forkFrom(
    point: string,
  ): Promise<ForkSource | { error: string } | { awake: true }> {
    const status = this.status()
    if (!status) return { error: 'no such agent' }
    if (this.#turning)
      return { error: 'The agent is answering; fork it after.' }
    if (this.#forking) return { error: 'The agent is already being forked.' }
    if (Number(this.#meta('forks') ?? 0) >= limits.forksPerAgent)
      return { error: `An agent forks at most ${limits.forksPerAgent} times.` }
    this.#forking = true
    const linux = this.#machine()
    try {
      // An awake machine sleeps first, in a step of its own, and the point
      // is then copied from the sleeping machine's rows (L-122). Within
      // `limits.idleMs` of a wake from its snapshot it doesn't: the restore's
      // copy of the guest's memory may still be held, and a sleep beside it
      // reset the isolate (L-127). The caller asks again until then
      // (fork.ts). A machine that stopped answering never finishes: it is
      // dropped unsaved, as before a tool call (tools.ts).
      if (linux.state === 'awake') {
        if (Date.now() - this.#restoredAt < limits.idleMs) {
          this.#forking = false
          return { awake: true }
        }
        const slept = await within(linux.sleep(), limits.wakeMs)
        if (slept) this.#emit({ t: 'slept', bytes: slept.bytes, idle: false })
      }
      await within(
        linux.snapshot(point, Date.now(), limits.snapshotsKept),
        limits.wakeMs,
      )
    } catch (error) {
      this.#forking = false
      if (!(error instanceof TimedOut)) throw error
      void linux.drop(limits.wakeCheckMs)
      throw new Error(
        `This agent's Linux stopped answering while it was snapshotted for the fork. Send the agent a message (it restores from its last sleep) and fork again, or delete it.`,
      )
    }
    return {
      name: status.name,
      turns: Number(this.#meta('turns')),
      history: JSON.stringify(this.#history()),
      log: JSON.stringify(this.#log()),
    }
  }

  /** One page of point `point`'s rows, for the fork being made. */
  forkRows(point: string, table: PointTable, after: number) {
    return this.#machine().pointRows(point, table, after, limits.copyBytes)
  }

  /** Ends a fork on this side, and tells the page where it went. */
  forkDone(to: string | null, ms?: number): void {
    this.#forking = false
    if (!to) return
    this.#setMeta('forks', Number(this.#meta('forks') ?? 0) + 1)
    this.#emit({ t: 'fork', to, ms })
  }

  /** Makes this agent a fork of `source`; the Worker calls it once. */
  async becomeFork(made: Made, source: ForkSource): Promise<void> {
    if (this.#meta('expiresAt') !== undefined)
      throw new Error('this agent exists')
    this.#start(made)
    this.#setMeta('turns', source.turns)
    this.#remember(JSON.parse(source.history) as ModelMessage[])
    for (const event of JSON.parse(source.log) as Event[]) this.#keep(event)
    this.#keep({ t: 'forked', from: source.name })
    this.#machine(made.name)
    // Scheduled now, not at adopt: a fork that fails half made still goes.
    await this.schedule(new Date(made.expiresAt), 'expire')
  }

  /** Adds rows of the point a fork is made from. */
  putForkRows(point: string, table: PointTable, rows: PointRow[]): void {
    this.#machine().putPointRows(point, table, rows)
  }

  /** On a fork, once every row is here: its Linux becomes that point, asleep. */
  async adoptFork(point: string, expiresAt: number): Promise<void> {
    const linux = this.#machine()
    linux.finishPoint(point, Date.now())
    await linux.rewind(point)
    // Stored last: an agent with a deadline is a made one.
    this.#setMeta('expiresAt', expiresAt)
  }

  /** Puts the Linux to sleep once nothing has used it for `limits.idleMs`. */
  async idle(): Promise<void> {
    const last = Number(this.#meta('usedAt') ?? 0)
    if (this.#turning) return
    // A check that comes early (its delay is whole seconds) looks again when
    // the idle time has passed, instead of leaving the Linux awake until the
    // next use; an answer schedules its own check when it ends.
    const left = limits.idleMs - (Date.now() - last)
    if (left > 0) {
      await this.schedule(Math.ceil(left / 1000), 'idle')
      return
    }
    // A guest that stopped being run never finishes its sleep, and the sleep
    // holds the machine: every wake waited behind it (L-143, 233 s once). It
    // is dropped unsaved instead, and the next command restores the last sleep.
    const linux = this.#machine()
    try {
      const slept = await within(linux.sleep(), limits.wakeMs)
      if (slept) this.#emit({ t: 'slept', bytes: slept.bytes, idle: true })
    } catch (error) {
      if (!(error instanceof TimedOut)) throw error
      await linux.drop(limits.wakeCheckMs)
    }
  }

  /**
   * The scheduled deadline: deletes the agent unless a use moved its
   * deadline, and then waits for that one. A fork that failed half made has
   * no stored deadline and goes now.
   */
  async expire(): Promise<void> {
    const expiresAt = this.#meta('expiresAt')
    if (typeof expiresAt === 'number' && Date.now() < expiresAt) {
      await this.schedule(new Date(expiresAt), 'expire')
      return
    }
    await this.remove()
  }

  /** Deletes the agent, its Linux and every row they stored, now. */
  async remove(): Promise<void> {
    this.#ending = true
    // The gate counts it as alive until told. Told or not, the agent goes:
    // a scheduled call that fails isn't tried again, and the gate stops
    // counting it at its maximum age anyway.
    const id = this.#meta('id')
    if (typeof id === 'string')
      await this.env.GATE.get(this.env.GATE.idFromName('gate'))
        .gone(id)
        .catch(() => {})
    for (const connection of this.getConnections()) {
      connection.send(JSON.stringify({ t: 'gone' }))
      connection.close(4410, 'expired')
    }
    await this.#linux?.stop()
    this.#linux = undefined
    await this.destroy()
  }

  async #turn(text: string, turns: number): Promise<void> {
    const gate = this.env.GATE.get(this.env.GATE.idFromName('gate'))
    const reserved = await gate.reserve(limits.stepsPerTurn, Date.now())
    if (!reserved.ok) {
      this.#emit({ t: 'error', message: reserved.reason })
      this.#emit({ t: 'done', turnsLeft: limits.turns - turns })
      return
    }
    this.#setMeta('turns', turns + 1)
    // Stored, so a reset isolate's next start can end this answer (onStart).
    this.#setMeta('answering', true)
    this.#emit({ t: 'you', text })
    const linux = this.#machine()
    const tools = linuxTools(linux, {
      woke: (wake) => {
        if (wake.how === 'restored') this.#restoredAt = Date.now()
        this.#emit({
          t: 'linux',
          how: wake.how,
          evicted: wake.evicted,
          snapshotBytes: linux.usage().snapshotBytes,
        })
      },
      slept: (bytes) => this.#emit({ t: 'slept', bytes, idle: false }),
      retried: (seconds) => this.#emit({ t: 'retried', seconds }),
    })
    const history = this.#history()
    history.push({ role: 'user', content: text })
    let steps = 0
    let tokens = 0
    // Calls whose input the model got wrong never reach a tool; each step's
    // end reports them.
    const seen = new Set<string>()
    // A machine that didn't wake ends the answer with its own message.
    const stop = new AbortController()
    let deadline: ReturnType<typeof setTimeout> | undefined
    let stuck: string | undefined
    const calls = watched(tools, {
      stuck: (error) => {
        stuck = error.message
        stop.abort(error)
      },
      called: (id, name, input) => {
        seen.add(id)
        this.#emit({ t: 'call', id, name, input: show(input) })
      },
      returned: (id, name, output, failed) => {
        this.#emit({ t: 'result', id, name, output: show(output), failed })
        this.#used()
      },
    })
    try {
      // Whole steps, not a token stream: the page shows each call and its
      // result as a line, and a step's words once it is done.
      // The whole answer has a deadline: whatever it waits on, a visitor
      // gets an error to send again after, never silence (L-143).
      deadline = setTimeout(() => {
        stuck = `This answer took over ${limits.turnMs / 1000} s and was stopped. Send the message again.`
        stop.abort(new Error(stuck))
      }, limits.turnMs)
      const ended = new Promise<never>((_, reject) => {
        stop.signal.addEventListener('abort', () => reject(stop.signal.reason), {
          once: true,
        })
      })
      const result = await Promise.race([ended, generateText({
        model: createWorkersAI({ binding: bounded(this.env.AI) })(MODEL),
        system: SYSTEM,
        messages: history,
        tools: calls,
        maxOutputTokens: limits.outputTokens,
        abortSignal: stop.signal,
        stopWhen: [
          stepCountIs(limits.stepsPerTurn),
          () => tokens >= limits.tokensPerTurn,
        ],
        onStepFinish: (step) => {
          steps++
          tokens +=
            (step.usage.inputTokens ?? 0) + (step.usage.outputTokens ?? 0)
          for (const part of step.content) {
            if (part.type !== 'tool-error' || seen.has(part.toolCallId))
              continue
            this.#emit({
              t: 'call',
              id: part.toolCallId,
              name: part.toolName,
              input: show(part.input),
            })
            this.#emit({
              t: 'result',
              id: part.toolCallId,
              name: part.toolName,
              output: show(String(part.error)),
              failed: true,
            })
          }
          if (step.text.trim()) this.#emit({ t: 'text', text: step.text })
        },
      })])
      this.#remember([...history, ...result.response.messages])
    } catch (error) {
      this.#emit({
        t: 'error',
        message: stuck ?? `The model call failed: ${String(error)}`,
      })
    } finally {
      clearTimeout(deadline)
      await gate.settle(reserved.id, limits.stepsPerTurn - steps, tokens)
      this.#setMeta('answering', false)
      this.#emit({ t: 'done', turnsLeft: limits.turns - turns - 1 })
      if (this.#linux?.state === 'awake') this.#used()
    }
  }

  /** Notes a use of the Linux and schedules the check that sleeps it. */
  #used(): void {
    this.#setMeta('usedAt', Date.now())
    void this.schedule(Math.ceil(limits.idleMs / 1000), 'idle')
  }

  #machine(name?: string): Linux {
    this.#linux ??= new Linux(this.ctx.storage.sql, {
      name: name ?? String(this.#meta('name')),
      kernel: kernelModule,
      memoryMiB: limits.memoryMiB,
      diskBytes: limits.diskBytes,
    })
    return this.#linux
  }

  /** Sends an event to every open page and keeps it for pages that come later. */
  #emit(event: Event): void {
    this.#keep(event)
    this.#send(event)
  }

  #send(event: Event): void {
    this.broadcast(JSON.stringify(event))
  }

  #keep(event: Event): void {
    this.#tables()
    this.ctx.storage.sql.exec(
      'INSERT INTO agent_log (event) VALUES (?)',
      JSON.stringify(event),
    )
  }

  #log(): Event[] {
    this.#tables()
    return this.ctx.storage.sql
      .exec('SELECT event FROM agent_log ORDER BY seq')
      .toArray()
      .map((row) => JSON.parse(String(row.event)) as Event)
  }

  #history(): ModelMessage[] {
    const raw = this.#meta('history')
    return typeof raw === 'string' ? (JSON.parse(raw) as ModelMessage[]) : []
  }

  #remember(messages: ModelMessage[]): void {
    this.#setMeta(
      'history',
      JSON.stringify(trimmed(messages, limits.historyBytes)),
    )
  }

  #tables(): void {
    const sql = this.ctx.storage.sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
    )
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL)',
    )
  }

  #meta(key: string): unknown {
    this.#tables()
    const row = this.ctx.storage.sql
      .exec('SELECT v FROM agent_meta WHERE k = ?', key)
      .toArray()[0]
    return row ? JSON.parse(String(row.v)) : undefined
  }

  #setMeta(key: string, value: unknown): void {
    this.#tables()
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO agent_meta VALUES (?, ?)',
      key,
      JSON.stringify(value),
    )
  }
}
