// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One visitor's agent: a Durable Object that holds the conversation and the
 * id of the agent's Hermitbox sandbox, and answers each message with the
 * model on Workers AI and the tools in tools.ts.
 *
 * The page talks to it over one hibernatable WebSocket: it sends a message,
 * and the agent sends back every step as it happens (the computer woken and
 * how long that took, each command and its output, each URL, the words) and
 * keeps them in a log, so a page that comes back later sees them all. The
 * sandbox's sleep is Hermitbox's: it sleeps after `limits.idleS` unused, and
 * the next message wakes it here, timed.
 *
 * Not for the page, the gate or making agents (worker.ts, gate.ts), nor the
 * sandbox's settings (computer.ts).
 */

import { DurableObject } from 'cloudflare:workers'
import { generateText, type ModelMessage, stepCountIs } from 'ai'
import type { Sandbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { createWorkersAI } from 'workers-ai-provider'
import { SECOND_MS } from '../../../control/src/durations.ts'
import {
  awake,
  client,
  dataBytes,
  find,
  full,
  type HermitboxEnv,
  make,
  wake,
} from './computer.ts'
import type { Gate } from './gate.ts'
import { trimmed } from './history.ts'
import { bounds, limits, RENEW_STEP_MS } from './limits.ts'
import { agentTools, clip } from './tools.ts'

/** A model on Workers AI that calls tools with well-formed input. */
const MODEL = '@cf/zai-org/glm-4.7-flash'

const SYSTEM = `You are an AI agent with a Linux computer of your own: a Hermitbox sandbox running Debian 12 with Python 3.12 (NumPy, pandas, Matplotlib), bash and the usual command-line tools, but no Node.js and no internet. /data is your working directory and keeps your files. It has a quarter of a CPU and ${limits.memoryMb} MB of memory, so prefer small, quick programs.

Do the work on the computer with your tools, then answer briefly and plainly, saying what you ran and what you made.
- sandbox_shell runs a shell command in /data (${limits.commandS} s at most).
- sandbox_write, sandbox_read and sandbox_list_files work on files, by paths relative to /data.
- To show anything in a browser (a page, an app, a chart), write it under /data and call sandbox_serve with a command that listens on 0.0.0.0, such as "python3 -m http.server 8000 --directory site" with the page saved as site/index.html. It answers with a public URL for the server's root: give that URL to the user, with the file name added when the page is not index.html. Pages must use relative links (no leading /). The user's browser has internet, so a page may load scripts from a CDN.
- The computer sleeps after ${limits.idleS} seconds unused and wakes on your next command or a visit to one of its URLs, with its files; servers you started with sandbox_serve start again when it wakes.`

/** How much of a tool's input or output the page is shown. */
const SHOWN = 2048

/** What the page is sent, and kept for a page that comes later. */
export type Event =
  | { t: 'made'; ms: number }
  | { t: 'you'; text: string }
  | { t: 'woke'; ms: number }
  | { t: 'awake' }
  | { t: 'call'; id: string; name: string; input: string }
  | { t: 'result'; id: string; name: string; output: string; failed: boolean }
  | { t: 'url'; port: number; url: string }
  | { t: 'text'; text: string }
  | { t: 'done'; turnsLeft: number }
  | { t: 'error'; message: string }

/** A new agent, as the Worker makes it. */
export interface Made {
  id: string
  name: string
  createdAt: number
  /** When it is deleted unless it is used. */
  expiresAt: number
  /** When it is deleted however often it is used: its maximum age. */
  maxAt: number
}

type Meta = Made & {
  sandbox: string
  turns: number
  renewedAt: number
  /** When the answer under way started, or 0. */
  answering: number
  servers: Record<string, string>
}

export interface Status {
  name: string
  createdAt: number
  expiresAt: number
  turnsLeft: number
  busy: boolean
  computer: 'awake' | 'asleep' | 'gone'
  servers: { port: number; url: string }[]
  idleS: number
}

function show(value: unknown): string {
  return typeof value === 'string' ? cut(value) : JSON.stringify(shown(value))
}

function cut(text: string) {
  return text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text
}

/** `value` with each string in it cut, so its JSON stays whole for the page;
 * a cut field brings the length it had, as `<field>Chars`. */
function shown(value: unknown): unknown {
  if (typeof value === 'string') return cut(value)
  if (Array.isArray(value)) return value.map(shown)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      typeof item === 'string' && item.length > SHOWN
        ? [
            [key, cut(item)],
            [`${key}Chars`, item.length],
          ]
        : [[key, shown(item)]],
    ),
  )
}

/** The AI binding with every call cut after `limits.modelCallMs`. */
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

/** The Worker's bindings an agent uses (`env.ts` has them all). */
export type SessionEnv = HermitboxEnv & {
  GATE: DurableObjectNamespace<Gate>
  AI: Ai
  AGENT_AWAKE?: string
}

export class AgentSession extends DurableObject<SessionEnv> {
  constructor(ctx: DurableObjectState, env: SessionEnv) {
    super(ctx, env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS log (n INTEGER PRIMARY KEY, event TEXT NOT NULL)',
    )
  }

  async #meta(): Promise<Meta | undefined> {
    return this.ctx.storage.get<Meta>('meta')
  }

  async #save(meta: Meta) {
    await this.ctx.storage.put('meta', meta)
  }

  #hb() {
    return client(this.env)
  }

  /** Makes the agent and its sandbox; the Worker calls it once. Says how
   * long Hermitbox took to make the sandbox. */
  async create(made: Made): Promise<{ ms: number }> {
    if (await this.#meta()) throw new Error('this agent exists')
    const ttlS = Math.ceil((made.maxAt - Date.now()) / SECOND_MS)
    const started = Date.now()
    // The Worker gets the error's words alone, so a full host is said here.
    const box = await make(this.#hb(), made.id, ttlS).catch((error) => {
      throw full(error)
        ? new Error('the host running the computers is full right now')
        : error
    })
    const ms = Date.now() - started
    await this.#save({
      ...made,
      sandbox: box.id,
      turns: 0,
      renewedAt: made.createdAt,
      answering: 0,
      servers: {},
    })
    await this.ctx.storage.setAlarm(made.expiresAt)
    this.#emit({ t: 'made', ms })
    return { ms }
  }

  /** The agent as the page shows it, with its sandbox's state from
   * Hermitbox; null once it is gone. */
  async status(): Promise<Status | null> {
    const meta = await this.#meta()
    if (!meta) return null
    const found = await find(this.#hb(), meta.sandbox)
    return {
      name: meta.name,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      turnsLeft: limits.turns - meta.turns,
      busy: this.#busy(meta),
      computer: found.state,
      servers: Object.entries(meta.servers).map(([port, url]) => ({
        port: Number(port),
        url,
      })),
      idleS: limits.idleS,
    }
  }

  /** Whether an answer is under way: one cut off by a reset object counts
   * only until its own deadline. */
  #busy(meta: Meta) {
    return (
      meta.answering > 0 &&
      Date.now() - meta.answering < limits.turnMs + limits.modelCallMs
    )
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket')
      return new Response(null, { status: StatusCodes.UPGRADE_REQUIRED })
    const [page, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server)
    await this.#renew()
    const status = await this.status()
    if (!status) {
      server.close(4404, 'no such agent')
    } else {
      server.send(JSON.stringify({ t: 'hello', ...status, log: this.#log() }))
    }
    return new Response(null, {
      status: StatusCodes.SWITCHING_PROTOCOLS,
      webSocket: page,
    })
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return
    let text: unknown
    try {
      text = (JSON.parse(message) as { text?: unknown }).text
    } catch {
      return
    }
    if (typeof text !== 'string' || !text.trim()) return
    // Sent to this page alone and not kept (`own`); refused before an answer
    // starts, so `final` tells the page to take input again.
    const refuse = (reason: string) =>
      socket.send(
        JSON.stringify({ t: 'error', message: reason, final: true, own: true }),
      )
    const meta = await this.#meta()
    if (!meta) return refuse('This agent is gone. Reload for a new one.')
    if (text.length > limits.promptChars)
      return refuse(`Keep a message under ${limits.promptChars} characters.`)
    if (this.#busy(meta))
      return refuse('The agent is still answering the last message.')
    if (meta.turns >= limits.turns)
      return refuse(
        `This agent has answered its ${limits.turns} messages. Open the page with #new for another.`,
      )
    await this.#renew()
    await this.#turn(text.trim())
  }

  /** A use: the deadline moves to `limits.lifetimeMs` from now, or to the
   * maximum age if sooner, once the last move is `RENEW_STEP_MS` old. */
  async #renew() {
    const meta = await this.#meta()
    if (!meta) return
    const now = Date.now()
    if (now - meta.renewedAt < RENEW_STEP_MS) return
    const next = Math.min(now + limits.lifetimeMs, meta.maxAt)
    await this.#save({
      ...meta,
      renewedAt: now,
      expiresAt: Math.max(next, meta.expiresAt),
    })
  }

  /** Ends the agent, saying why, when its files pass `limits.dataBytes` or
   * can't be counted (`dataBytes`). */
  async #overfull(box: Sandbox, end: (message: string) => Promise<void>) {
    if ((await dataBytes(box)) <= limits.dataBytes) return false
    await end(
      `This agent's files passed ${limits.dataBytes / 1024 / 1024} MB, the most an agent keeps, or could not be counted, so it and its computer were deleted. Reload for a new one.`,
    )
    await this.remove()
    return true
  }

  async #turn(text: string) {
    let meta = (await this.#meta()) as Meta
    const gate = this.env.GATE.get(this.env.GATE.idFromName('gate'))
    const reserved = await gate.reserve(limits.stepsPerTurn, Date.now())
    const end = async (message?: string) => {
      if (message) this.#emit({ t: 'error', message })
      const now = (await this.#meta()) as Meta
      await this.#save({ ...now, answering: 0 })
      this.#emit({ t: 'done', turnsLeft: limits.turns - now.turns })
    }
    this.#emit({ t: 'you', text })
    if (!reserved.ok) return end(reserved.reason)
    meta = { ...meta, answering: Date.now() }
    await this.#save(meta)
    let steps = 0
    let tokens = 0
    let box: Sandbox | undefined
    try {
      const hb = this.#hb()
      const found = await find(hb, meta.sandbox)
      if (found.state === 'gone') {
        await end(
          "This agent's computer is gone: it ended at its time limit. Reload for a new agent.",
        )
        return this.remove()
      }
      if (found.state === 'asleep') {
        if ((await awake(hb)) >= bounds(this.env).awake)
          return end(
            `The demo runs ${bounds(this.env).awake} agents' computers at once, and all are busy. Send your message again in a minute.`,
          )
        this.#emit({ t: 'woke', ms: await wake(found.box) })
      } else this.#emit({ t: 'awake' })
      // Counted once the computer is ready: a message refused before then
      // is the visitor's to send again.
      meta = { ...meta, turns: meta.turns + 1 }
      await this.#save(meta)
      box = found.box
      const history = await this.#history()
      history.push({ role: 'user', content: text })
      const tools = agentTools(box, {
        called: (id, name, input) =>
          this.#emit({ t: 'call', id, name, input: show(input) }),
        returned: (id, name, output, failed) =>
          this.#emit({ t: 'result', id, name, output: show(output), failed }),
        served: (port, url) => {
          meta.servers[String(port)] = url
          this.#emit({ t: 'url', port, url })
        },
      })
      const stop = AbortSignal.timeout(limits.turnMs)
      const result = await generateText({
        model: createWorkersAI({ binding: bounded(this.env.AI) })(MODEL),
        system: SYSTEM,
        messages: history,
        tools,
        maxOutputTokens: limits.outputTokens,
        abortSignal: stop,
        stopWhen: [
          stepCountIs(limits.stepsPerTurn),
          () => tokens >= limits.tokensPerTurn,
        ],
        onStepFinish: (step) => {
          steps++
          tokens +=
            (step.usage.inputTokens ?? 0) + (step.usage.outputTokens ?? 0)
          if (step.text.trim()) this.#emit({ t: 'text', text: step.text })
        },
      })
      await this.#remember([...history, ...result.response.messages])
      const latest = (await this.#meta()) as Meta
      await this.#save({ ...latest, servers: meta.servers })
      if (await this.#overfull(box, end)) return
      await end()
    } catch (error) {
      // An answer that failed may have written as much as one that didn't.
      if (box && (await this.#overfull(box, end))) return
      const why =
        error instanceof DOMException && error.name === 'TimeoutError'
          ? `This answer took over ${limits.turnMs / SECOND_MS} s and was stopped. Send the message again.`
          : full(error)
            ? 'The host running the computers is full right now. Send your message again in a minute.'
            : `The answer failed: ${String(clip(String(error)))}`
      await end(why)
    } finally {
      await gate.settle(reserved.id, limits.stepsPerTurn - steps, tokens)
    }
  }

  async #history(): Promise<ModelMessage[]> {
    return (await this.ctx.storage.get<ModelMessage[]>('history')) ?? []
  }

  async #remember(messages: ModelMessage[]) {
    await this.ctx.storage.put(
      'history',
      trimmed(messages, limits.historyBytes),
    )
  }

  /** Sends an event to every open page and keeps it for pages that come later. */
  #emit(event: Event) {
    this.ctx.storage.sql.exec(
      'INSERT INTO log (event) VALUES (?)',
      JSON.stringify(event),
    )
    const text = JSON.stringify(event)
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(text)
      } catch {
        // A page that left; the log keeps the event for its return.
      }
    }
  }

  #log(): Event[] {
    return this.ctx.storage.sql
      .exec('SELECT event FROM log ORDER BY n')
      .toArray()
      .map((row) => JSON.parse(String(row.event)) as Event)
  }

  /** Deletes the agent's sandbox and everything the agent stored, now. */
  async remove() {
    const meta = await this.#meta()
    if (meta) {
      const found = await find(this.#hb(), meta.sandbox)
      if (found.state !== 'gone') await found.box.delete()
      await this.env.GATE.get(this.env.GATE.idFromName('gate')).gone(meta.id)
    }
    for (const socket of this.ctx.getWebSockets()) socket.close(4410, 'gone')
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  /** At the deadline: deleted, unless a use moved the deadline since. */
  async alarm() {
    const meta = await this.#meta()
    if (!meta) return
    if (Date.now() < meta.expiresAt)
      return this.ctx.storage.setAlarm(meta.expiresAt)
    await this.remove()
  }
}
