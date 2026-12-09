// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One MCP URL: a Durable Object named by a digest of the URL's secret. It makes the URL's first
 * sandbox, serves the URL's MCP requests with Hermitbox's own MCP server (`mcpServer` from the
 * CLI, the server `hermitbox mcp` runs) over an SDK client whose every request passes through
 * `scope.ts`, keeps a line for each call and each wake (`feed.ts`) and sends them to the page as
 * they happen. Its alarm watches the sandboxes after the last call: Hermitbox's idle timer puts
 * one to sleep, the object notes it, rests it after a while (its files go to the host's store and
 * its place on the host is freed), and deletes everything when the URL ends.
 *
 * Not for limits across URLs (`gate.ts`) or routing (`worker.ts`).
 */

import { DurableObject } from 'cloudflare:workers'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { Hermitbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { mcpServer } from '../../../cli/src/mcp-tools.ts'
import { MINUTE_MS, SECOND_MS } from '../../../control/src/durations.ts'
import { callEvents, type FeedEvent, toolCalls } from './feed.ts'
import type { Gate } from './gate.ts'
import { LEASE_MARGIN_MS } from './ledger.ts'
import { type Limits, type LimitVars, readLimits } from './limits.ts'
import { type MakeFields, type Owned, scopedFetch } from './scope.ts'

/** The newest lines a URL keeps for its page. */
export const FEED_LINES = 100
/** The largest MCP request body read, as `hermitbox mcp --http` takes. */
const MAX_BODY = 2 * 1024 * 1024
/** How often the alarm looks again at a sandbox that should be asleep and isn't yet. */
const LOOK_AGAIN_MS = 15 * SECOND_MS
/** How long past its idle timer a sandbox may stay awake before the alarm puts it to sleep. */
const OVERDUE_MS = 2 * MINUTE_MS
/** WebSocket's normal closure (RFC 6455, section 7.4.1); the runtime exports no name for it. */
const NORMAL_CLOSURE = 1000

type Phase = {
  /** Hermitbox's state, as this object last saw it. */
  state: string
  lastCall: number
  asleepAt?: number
  /** When the alarm looks again at one still awake past its idle timer. */
  watchAt?: number
}

type UrlRecord = {
  created: number
  lastUse: number
  /** The label value its sandboxes carry, so `sandbox_list` finds only them. */
  tag: string
  /** The Gate's key for this URL. */
  key: string
  owned: Owned
  phases: Record<string, Phase>
}

/** The tools Hermitbox serves from a sleeping sandbox's files without waking it. */
const FILE_TOOLS = new Set([
  'sandbox_read',
  'sandbox_write',
  'sandbox_list_files',
])

/** What a URL's object reads from the Worker's bindings, variables and secrets. */
export interface VisitorEnv extends LimitVars {
  GATE: DurableObjectNamespace<Gate>
  /** The Hermitbox host's public API address, and its project key (a secret). */
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  /** The image every sandbox of the demo runs. */
  MCP_IMAGE: string
}

const RECORD = 'record'
const FEED = 'feed'

export class Visitor extends DurableObject<VisitorEnv> {
  readonly #limits: Limits
  #record: UrlRecord | null = null
  #feed: FeedEvent[] = []

  constructor(state: DurableObjectState, env: VisitorEnv) {
    super(state, env)
    this.#limits = readLimits(env)
    state.blockConcurrencyWhile(async () => {
      this.#record = (await state.storage.get<UrlRecord>(RECORD)) ?? null
      this.#feed = (await state.storage.get<FeedEvent[]>(FEED)) ?? []
    })
  }

  get #gate() {
    return this.env.GATE.get(this.env.GATE.idFromName('gate'))
  }

  #until(record: UrlRecord) {
    return Math.min(
      record.lastUse + this.#limits.keepS * SECOND_MS,
      record.created + this.#limits.maxAgeS * SECOND_MS,
    )
  }

  #leaseUntil(now = Date.now()) {
    return now + this.#limits.idleS * SECOND_MS + LEASE_MARGIN_MS
  }

  #make(record: UrlRecord): MakeFields {
    return {
      image: this.env.MCP_IMAGE,
      network: 'none',
      units: 1,
      ttl: this.#limits.maxAgeS,
      idle: this.#limits.idleS,
      labels: { demo: 'mcp', url: record.tag },
    }
  }

  async #save() {
    await this.ctx.storage.put({ [RECORD]: this.#record, [FEED]: this.#feed })
  }

  /** Adds lines to the feed and sends them, with the sandboxes' states, to every open page. */
  async #tell(events: FeedEvent[]) {
    this.#feed = [...this.#feed, ...events].slice(-FEED_LINES)
    await this.#save()
    const message = JSON.stringify({ events, sandboxes: this.#sandboxes() })
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message)
      } catch {
        // A page that went away; its socket closes by itself.
      }
    }
  }

  #sandboxes() {
    const record = this.#record
    if (!record) return []
    return record.owned.sandboxes.map((id) => ({
      id,
      state: record.phases[id]?.state ?? 'unknown',
    }))
  }

  /** A client for the host's API whose requests are this URL's alone (`scope.ts`). */
  #client(record: UrlRecord) {
    const hooks = {
      admit: (_kind: 'make' | 'wake', sandbox?: string) =>
        this.#gate.awake(sandbox, this.#leaseUntil()),
      made: async (sandbox: string, ms: number) => {
        record.owned.sandboxes.push(sandbox)
        record.phases[sandbox] = { state: 'running', lastCall: Date.now() }
        await this.#gate.awake(sandbox, this.#leaseUntil(), true)
        await this.#tell([{ kind: 'made', at: Date.now(), sandbox, ms }])
      },
      deleted: async (sandbox: string) => {
        record.owned.sandboxes = record.owned.sandboxes.filter(
          (id) => id !== sandbox,
        )
        delete record.phases[sandbox]
        await this.#gate.asleep(sandbox)
        await this.#tell([{ kind: 'deleted', at: Date.now(), sandbox }])
      },
      snapshotted: async (_sandbox: string, snapshot: string) => {
        record.owned.snapshots.push(snapshot)
        await this.#save()
      },
      woke: async (sandbox: string, ms: number, tier?: string) => {
        record.phases[sandbox] = { state: 'running', lastCall: Date.now() }
        await this.#tell([{ kind: 'woke', at: Date.now(), sandbox, ms, tier }])
      },
    }
    return new Hermitbox({
      url: this.env.HERMITBOX_API_URL,
      key: this.env.HERMITBOX_API_KEY,
      fetch: scopedFetch({
        api: this.env.HERMITBOX_API_URL,
        owned: () => record.owned,
        make: this.#make(record),
        sandboxes: this.#limits.sandboxes,
        hooks,
      }),
    })
  }

  /** Makes this URL and its first sandbox: null, or why not. */
  async create(key: string, address: string): Promise<string | null> {
    if (this.#record) return 'This URL exists already'
    const now = Date.now()
    const record: UrlRecord = {
      created: now,
      lastUse: now,
      tag: crypto.randomUUID(),
      key,
      owned: { sandboxes: [], snapshots: [] },
      phases: {},
    }
    const refused = await this.#gate.url(key, address, this.#until(record))
    if (refused) return refused
    this.#record = record
    try {
      await this.#client(record).sandbox({ image: this.env.MCP_IMAGE })
    } catch (error) {
      this.#record = null
      await this.#gate.keep(key, 0)
      await this.ctx.storage.deleteAll()
      return error instanceof Error ? error.message : 'The host refused'
    }
    await this.#save()
    await this.#schedule()
    return null
  }

  /** What the page shows: the sandboxes as the host has them now, the feed and the URL's end. */
  async view() {
    const record = this.#record
    if (!record) return null
    // The host's states now, for this answer alone: the alarm is what notes a change.
    const sandboxes = await Promise.all(
      record.owned.sandboxes.map(async (id) => {
        const answer = await this.#api(`/v1/sandboxes/${id}`, 'GET')
        const state = answer.ok
          ? ((await answer.json()) as { state: string }).state
          : (record.phases[id]?.state ?? 'unknown')
        return { id, state }
      }),
    )
    return {
      sandboxes,
      events: this.#feed,
      until: this.#until(record),
      idleS: this.#limits.idleS,
    }
  }

  async fetch(request: Request): Promise<Response> {
    const record = this.#record
    if (!record)
      return Response.json(
        {
          error:
            'This URL has ended or never existed. Get a new one on the page.',
        },
        { status: StatusCodes.NOT_FOUND },
      )
    if (request.headers.get('upgrade') === 'websocket') {
      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1])
      return new Response(null, {
        status: StatusCodes.SWITCHING_PROTOCOLS,
        webSocket: pair[0],
      })
    }
    return this.#mcp(request, record)
  }

  async #mcp(request: Request, record: UrlRecord) {
    const length = Number(request.headers.get('content-length') ?? 0)
    if (length > MAX_BODY)
      return new Response('MCP request too large', {
        status: StatusCodes.REQUEST_TOO_LONG,
      })
    const body =
      request.method === 'POST'
        ? await request
            .clone()
            .json()
            .catch(() => null)
        : null
    const calls = toolCalls(body)
    const now = Date.now()
    const asleep = new Set(
      Object.entries(record.phases)
        .filter(([, phase]) => phase.state !== 'running')
        .map(([id]) => id),
    )
    if (calls.length > 0) {
      record.lastUse = now
      await this.#gate.keep(record.key, this.#until(record))
      for (const call of calls) {
        const id = call.args.id
        const phase = typeof id === 'string' ? record.phases[id] : undefined
        if (!phase) continue
        phase.lastCall = now
        if (phase.state === 'running')
          await this.#gate.awake(id as string, this.#leaseUntil(now), true)
      }
    }
    // Files are served while a sandbox sleeps, not while it rests (its data is in the host's
    // store, on no node), so a file call to a resting sandbox wakes it first.
    for (const call of calls) {
      const id = call.args.id
      if (
        FILE_TOOLS.has(call.tool) &&
        typeof id === 'string' &&
        record.phases[id]?.state === 'resting'
      )
        await this.#client(record)
          .sandbox(id)
          .catch(() => undefined)
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    const server = mcpServer(this.#client(record), {
      instructions: this.#instructions(record),
    })
    await server.connect(transport)
    let response: Response
    try {
      response = await transport.handleRequest(request)
    } finally {
      await server.close()
    }
    if (calls.length > 0) {
      const answer = await response
        .clone()
        .json()
        .catch(() => null)
      const events = callEvents(calls, answer, now, Date.now() - now)
      for (const event of events)
        if (event.kind === 'call' && event.sandbox && asleep.has(event.sandbox))
          event.asleep = record.phases[event.sandbox]?.state !== 'running'
      await this.#tell(events)
      await this.#schedule()
    }
    return response
  }

  #instructions(record: UrlRecord) {
    const ids = record.owned.sandboxes
    return [
      ids.length > 0
        ? `Your sandbox is ${ids[0]}; pass it as \`id\`.`
        : 'This URL has no sandbox now; sandbox_create makes one.',
      'Commands start in its data directory, /data, where files last; everything else is temporary.',
      'It has no internet.',
      `It sleeps after ${this.#limits.idleS} s without a call, which ends its processes, and the next command wakes it with its files.`,
      'sandbox_expose gives a public URL for a port while it is awake.',
      `This URL holds ${this.#limits.sandboxes} sandboxes at once; sandbox_list shows them.`,
    ].join(' ')
  }

  async #api(path: string, method: string) {
    return fetch(new URL(path, this.env.HERMITBOX_API_URL), {
      method,
      headers: {
        authorization: `Bearer ${this.env.HERMITBOX_API_KEY}`,
        'content-type': 'application/json',
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
    })
  }

  /** The alarm for the next thing to watch: a sleep due, a rest due, or the URL's end. */
  async #schedule() {
    const record = this.#record
    if (!record) return
    const times = [this.#until(record)]
    for (const phase of Object.values(record.phases)) {
      if (phase.state === 'running')
        times.push(
          Math.max(this.#leaseUntil(phase.lastCall), phase.watchAt ?? 0),
        )
      else if (phase.state === 'sleeping')
        times.push(
          (phase.asleepAt ?? Date.now()) + this.#limits.restS * SECOND_MS,
        )
    }
    await this.ctx.storage.setAlarm(
      Math.max(Date.now() + SECOND_MS, Math.min(...times)),
    )
  }

  async alarm() {
    const record = this.#record
    if (!record) return
    const now = Date.now()
    if (now >= this.#until(record)) return this.#end(record)
    const events: FeedEvent[] = []
    for (const id of record.owned.sandboxes) {
      const phase = record.phases[id] ?? { state: 'unknown', lastCall: 0 }
      record.phases[id] = phase
      const answer = await this.#api(`/v1/sandboxes/${id}`, 'GET')
      if (!answer.ok) continue
      const { state } = (await answer.json()) as { state: string }
      if (state === 'sleeping' && phase.state !== 'sleeping') {
        phase.asleepAt = now
        events.push({ kind: 'asleep', at: now, sandbox: id })
        await this.#gate.asleep(id)
      } else if (
        state === 'sleeping' &&
        now >= (phase.asleepAt ?? now) + this.#limits.restS * SECOND_MS &&
        (await this.#api(`/v1/sandboxes/${id}/rest`, 'POST')).ok
      ) {
        phase.state = 'resting'
        events.push({ kind: 'resting', at: now, sandbox: id })
        continue
      } else if (
        state === 'running' &&
        now >= this.#leaseUntil(phase.lastCall)
      ) {
        // Awake past the idle timer (a process kept it busy, or the host's sweep is late): it
        // keeps its lease while the alarm looks again, and is put to sleep when long overdue.
        if (now >= this.#leaseUntil(phase.lastCall) + OVERDUE_MS)
          await this.#api(`/v1/sandboxes/${id}/sleep`, 'POST')
        phase.watchAt = now + LOOK_AGAIN_MS
        await this.#gate.awake(id, phase.watchAt + LEASE_MARGIN_MS, true)
      }
      phase.state = state
    }
    if (events.length > 0) await this.#tell(events)
    else await this.#save()
    await this.#schedule()
  }

  /** The URL's end: its sandboxes deleted, its room given back, its pages told. */
  async #end(record: UrlRecord) {
    for (const id of record.owned.sandboxes) {
      await this.#api(`/v1/sandboxes/${id}`, 'DELETE')
      await this.#gate.asleep(id)
    }
    await this.#gate.keep(record.key, 0)
    for (const socket of this.ctx.getWebSockets())
      socket.close(NORMAL_CLOSURE, 'This URL has ended')
    this.#record = null
    this.#feed = []
    await this.ctx.storage.deleteAll()
  }

  async webSocketMessage(socket: WebSocket) {
    // The page sends nothing but a ping; it is answered with the state as it is.
    socket.send(JSON.stringify({ events: [], sandboxes: this.#sandboxes() }))
  }
}
