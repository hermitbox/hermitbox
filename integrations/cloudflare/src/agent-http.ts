// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure HTTP handler implementing Hermitbox Sandbox Agent endpoints (`/_hermitbox/*`)
 * over a running Cloudflare Container instance's command execution and file operations.
 * Supports process execution/streaming, safe `/data`-confined file operations, and
 * port inspection without requiring Node built-ins or Worker global bindings.
 *
 * This module does not authenticate tokens or manage durable control-plane metadata.
 */

import {
  ContainerBackendError,
  type ContainerExecRequest,
  type ContainerExecResult,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import type { components } from '../../../sdk/typescript/src/generated/api.ts'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import type {
  OutputChunk,
  SpawnCommandRequest,
  SpawnedContainerProcess,
} from './sandbox-exec.ts'
import { encodeBase64 } from './tokens.ts'

type AgentProcess = components['schemas']['AgentProcess']
type AgentResult = components['schemas']['AgentResult']

export const SANDBOX_DATA_DIR = '/data'

const DEFAULT_MAX_COMPLETED_PROCESSES = 64
const DEFAULT_MAX_COMPLETED_BYTES = 8 * SDK_DEFAULTS.captureBytes
const DEFAULT_RETAIN_COMPLETED_MS =
  5 * SDK_DEFAULTS.units.m * SDK_DEFAULTS.secondMs

export type ProcessRegistryOptions = {
  maxCompletedProcesses?: number
  maxCompletedBytes?: number
  retainCompletedMs?: number
  now?: () => number
}

export type SandboxFileStatInfo = {
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  modified: number
}

export type AgentPortView = {
  port: number
  slot: number
  url: string
}

export type ContainerFileBridge = {
  readFile(path: string): Promise<Uint8Array>
  writeFile(path: string, data: Uint8Array): Promise<void>
  removeFile(path: string): Promise<void>
  stat(path: string): Promise<SandboxFileStatInfo>
  list(path: string): Promise<SandboxFileStatInfo[]>
  mkdir(path: string): Promise<void>
  move(from: string, to: string): Promise<void>
}

export type TrackedProcess = {
  view: AgentProcess
  chunks: OutputChunk[]
  capturedBytes: number
  stdoutTruncated: boolean
  stderrTruncated: boolean
  done: boolean
  completedAt?: number
  subscribers: Set<(chunk: OutputChunk) => void>
  promise: Promise<AgentResult>
  signal?(sig: string): Promise<void>
  writeStdin?(bytes: Uint8Array): Promise<void>
  closeStdin?(): Promise<void>
}

export type AgentRuntime = {
  exec(request: ContainerExecRequest): Promise<ContainerExecResult>
  spawn?(request: SpawnCommandRequest): Promise<SpawnedContainerProcess>
  files: ContainerFileBridge
  guardMutation?<T>(fn: () => Promise<T>): Promise<T>
  ports?(): Promise<AgentPortView[]>
  exposePort?(port: number): Promise<AgentPortView>
  unexposePort?(port: number): Promise<void>
}

export class ProcessRegistry {
  private readonly maxCompletedProcesses: number
  private readonly maxCompletedBytes: number
  private readonly retainCompletedMs: number
  private readonly now: () => number
  private readonly processes = new Map<string, TrackedProcess>()
  private readonly completedOrder = new Set<string>()
  private readonly idempotent = new Map<
    string,
    { fingerprint: string; procId: string }
  >()
  private readonly idempotentByProc = new Map<string, Set<string>>()
  private readonly pendingIdempotent = new Map<
    string,
    { fingerprint: string; promise: Promise<TrackedProcess> }
  >()
  private completedBytes = 0
  private nextPid = 100

  constructor(options: ProcessRegistryOptions = {}) {
    this.maxCompletedProcesses = Math.max(
      0,
      options.maxCompletedProcesses ?? DEFAULT_MAX_COMPLETED_PROCESSES,
    )
    this.maxCompletedBytes = Math.max(
      0,
      options.maxCompletedBytes ?? DEFAULT_MAX_COMPLETED_BYTES,
    )
    this.retainCompletedMs = Math.max(
      0,
      options.retainCompletedMs ?? DEFAULT_RETAIN_COMPLETED_MS,
    )
    this.now = options.now ?? (() => Date.now())
  }

  list(): AgentProcess[] {
    this.pruneCompleted()
    return [...this.processes.values()].map((item) => item.view)
  }

  retainedCompletedBytes(): number {
    this.pruneCompleted()
    return this.completedBytes
  }

  get(id: string): TrackedProcess | undefined {
    this.pruneCompleted()
    return this.processes.get(id)
  }

  getIdempotent(key: string) {
    this.pruneCompleted()
    return this.idempotent.get(key)
  }

  setIdempotent(key: string, fingerprint: string, procId: string) {
    if (!this.processes.has(procId)) return
    const prev = this.idempotent.get(key)
    if (prev && prev.procId !== procId) {
      const prevKeys = this.idempotentByProc.get(prev.procId)
      prevKeys?.delete(key)
      if (prevKeys && prevKeys.size === 0) {
        this.idempotentByProc.delete(prev.procId)
      }
    }
    this.idempotent.set(key, { fingerprint, procId })
    let keys = this.idempotentByProc.get(procId)
    if (!keys) {
      keys = new Set()
      this.idempotentByProc.set(procId, keys)
    }
    keys.add(key)
  }

  getPendingIdempotent(key: string) {
    return this.pendingIdempotent.get(key)
  }

  setPendingIdempotent(
    key: string,
    fingerprint: string,
    promise: Promise<TrackedProcess>,
  ) {
    this.pendingIdempotent.set(key, { fingerprint, promise })
  }

  clearPendingIdempotent(key: string) {
    this.pendingIdempotent.delete(key)
  }

  pushChunk(entry: TrackedProcess, chunk: OutputChunk) {
    if (entry.done || chunk.bytes.byteLength === 0) return
    const remaining = SDK_DEFAULTS.captureBytes - entry.capturedBytes
    if (remaining > 0) {
      const retainedLen = Math.min(chunk.bytes.byteLength, remaining)
      const retained = chunk.bytes.slice(0, retainedLen)
      entry.chunks.push({ stream: chunk.stream, bytes: retained })
      entry.capturedBytes += retained.byteLength
    }
    if (remaining < chunk.bytes.byteLength) {
      if (chunk.stream === 'stdout') entry.stdoutTruncated = true
      else entry.stderrTruncated = true
    }
    if (entry.subscribers.size > 0) {
      const liveChunk: OutputChunk = {
        stream: chunk.stream,
        bytes: chunk.bytes.slice(),
      }
      for (const listener of entry.subscribers) {
        listener(liveChunk)
      }
    }
  }

  private retire(procId: string): void {
    this.completedOrder.delete(procId)
    const entry = this.processes.get(procId)
    if (entry) {
      this.processes.delete(procId)
      if (entry.done) {
        this.completedBytes = Math.max(
          0,
          this.completedBytes - entry.capturedBytes,
        )
      }
    }
    const keys = this.idempotentByProc.get(procId)
    if (keys) {
      for (const key of keys) {
        this.idempotent.delete(key)
      }
      this.idempotentByProc.delete(procId)
    }
  }

  pruneCompleted(): void {
    const now = this.now()
    for (const procId of [...this.completedOrder]) {
      const entry = this.processes.get(procId)
      if (!entry) {
        this.retire(procId)
        continue
      }
      if (
        entry.subscribers.size === 0 &&
        entry.completedAt !== undefined &&
        now - entry.completedAt >= this.retainCompletedMs
      ) {
        this.retire(procId)
      }
    }
    for (const procId of [...this.completedOrder]) {
      if (
        this.completedOrder.size <= this.maxCompletedProcesses &&
        this.completedBytes <= this.maxCompletedBytes
      ) {
        break
      }
      if (this.maxCompletedProcesses >= 1 && this.completedOrder.size <= 1) {
        break
      }
      const entry = this.processes.get(procId)
      if (entry && entry.subscribers.size > 0) {
        continue
      }
      this.retire(procId)
    }
  }

  private markCompleted(entry: TrackedProcess): void {
    if (entry.done) return
    entry.done = true
    entry.completedAt = this.now()
    this.completedOrder.add(entry.view.id)
    this.completedBytes += entry.capturedBytes
    this.pruneCompleted()
  }

  private createEntry(
    runPromise: Promise<ContainerExecResult>,
    pidOverride?: number,
    callbacks?: {
      signal?: (sig: string) => Promise<void>
      writeStdin?: (bytes: Uint8Array) => Promise<void>
      closeStdin?: () => Promise<void>
      initialChunks?: OutputChunk[]
    },
  ): TrackedProcess {
    this.pruneCompleted()
    const id = crypto.randomUUID()
    const pid = pidOverride ?? this.nextPid++
    const entry: TrackedProcess = {
      view: { id, pid, running: true, result: null },
      chunks: [],
      capturedBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      done: false,
      subscribers: new Set(),
      signal: callbacks?.signal,
      writeStdin: callbacks?.writeStdin,
      closeStdin: callbacks?.closeStdin,
      promise: Promise.resolve({
        code: 0,
        durationMs: 0,
        killed: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      }),
    }
    for (const chunk of callbacks?.initialChunks ?? []) {
      this.pushChunk(entry, chunk)
    }
    const textEncoder = new TextEncoder()
    entry.promise = runPromise
      .then((res) => {
        if (entry.chunks.length === 0) {
          if (res.stdout) {
            this.pushChunk(entry, {
              stream: 'stdout',
              bytes: textEncoder.encode(res.stdout),
            })
          }
          if (res.stderr) {
            this.pushChunk(entry, {
              stream: 'stderr',
              bytes: textEncoder.encode(res.stderr),
            })
          }
        }
        const result: AgentResult = {
          code: res.code,
          durationMs: res.durationMs,
          killed: res.killed,
          timedOut: res.timedOut,
          stdoutTruncated:
            entry.stdoutTruncated || Boolean(res.stdoutTruncated),
          stderrTruncated:
            entry.stderrTruncated || Boolean(res.stderrTruncated),
        }
        entry.view = { id, pid, running: false, result }
        this.markCompleted(entry)
        return result
      })
      .catch((error) => {
        const msg = error instanceof Error ? error.message : String(error)
        if (entry.chunks.length === 0 && msg) {
          this.pushChunk(entry, {
            stream: 'stderr',
            bytes: textEncoder.encode(msg),
          })
        }
        const result: AgentResult = {
          code: 1,
          durationMs: 0,
          killed: false,
          timedOut: false,
          stdoutTruncated: entry.stdoutTruncated,
          stderrTruncated: entry.stderrTruncated,
        }
        entry.view = { id, pid, running: false, result }
        this.markCompleted(entry)
        return result
      })
    this.processes.set(id, entry)
    return entry
  }

  start(
    command: string | string[],
    options: Omit<ContainerExecRequest, 'command'>,
    run: (req: ContainerExecRequest) => Promise<ContainerExecResult>,
  ): TrackedProcess {
    return this.createEntry(run({ ...options, command }))
  }

  startSpawned(
    handle: SpawnedContainerProcess,
    initialChunks?: OutputChunk[],
  ): TrackedProcess {
    return this.createEntry(handle.promise, handle.pid, {
      signal: handle.signal,
      writeStdin: handle.writeStdin,
      closeStdin: handle.closeStdin,
      initialChunks,
    })
  }

  async killAll(): Promise<string[]> {
    const killed: string[] = []
    for (const [id, proc] of this.processes.entries()) {
      if (proc.view.running && proc.signal) {
        await proc.signal('SIGKILL')
        killed.push(id)
      }
    }
    return killed
  }
}

export function resolveSandboxPath(raw: string): string {
  if (raw.includes('\0')) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'File paths must not contain NUL bytes',
    )
  }
  const normalized = raw.replaceAll('\\', '/')
  const parts = (
    normalized.startsWith(`${SANDBOX_DATA_DIR}/`) ||
    normalized === SANDBOX_DATA_DIR
      ? normalized.slice(SANDBOX_DATA_DIR.length)
      : normalized
  )
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
  if (parts.some((segment) => segment === '..')) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Path "${raw}" escapes sandbox data directory`,
    )
  }
  return parts.length
    ? `${SANDBOX_DATA_DIR}/${parts.join('/')}`
    : SANDBOX_DATA_DIR
}

function errorJson(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status })
}

function mapFileError(error: unknown): Response {
  if (error instanceof ContainerBackendError) {
    const status =
      error.code === 'not_found'
        ? StatusCodes.NOT_FOUND
        : error.code === 'not_running' || error.code === 'generation_fenced'
          ? StatusCodes.CONFLICT
          : error.code === 'unsupported_capability'
            ? StatusCodes.UNPROCESSABLE_ENTITY
            : StatusCodes.BAD_REQUEST
    return errorJson(error.code, error.message, status)
  }
  const err = error as { name?: string; code?: string; message?: string }
  if (err?.code === 'ENOENT') {
    return errorJson(
      'not_found',
      err.message ?? 'File not found',
      StatusCodes.NOT_FOUND,
    )
  }
  return errorJson(
    'agent_error',
    err?.message ?? 'Agent operation failed',
    StatusCodes.INTERNAL_SERVER_ERROR,
  )
}

type ProcessStartBody = {
  command?: string | string[]
  cwd?: string | null
  env?: Record<string, string>
  timeout?: number | null
  stdin?: boolean
  pty?: boolean
  rows?: number | null
  cols?: number | null
}

async function processFingerprint(body: ProcessStartBody): Promise<string> {
  const sortedEnv = Object.entries(body.env ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  const canonical = {
    command: body.command ?? null,
    cwd: body.cwd ?? null,
    env: sortedEnv,
    timeout: body.timeout ?? null,
    stdin: Boolean(body.stdin),
    pty: Boolean(body.pty),
    rows: body.rows ?? null,
    cols: body.cols ?? null,
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(canonical)),
  )
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

export async function handleAgentRequest(
  request: Request,
  runtime: AgentRuntime,
  registry: ProcessRegistry,
): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()
  const runGuarded = <T>(fn: () => Promise<T>): Promise<T> =>
    runtime.guardMutation ? runtime.guardMutation(fn) : fn()

  try {
    if (method === 'GET' && path === '/_hermitbox/health') {
      return Response.json({
        ok: true,
        apiVersion: SDK_DEFAULTS.agentVersion,
      })
    }

    if (method === 'POST' && path === '/_hermitbox/processes') {
      const body = (await request.json()) as ProcessStartBody
      if (
        !body.command ||
        (Array.isArray(body.command) && !body.command.length)
      )
        return errorJson(
          'invalid_request',
          'command is required',
          StatusCodes.UNPROCESSABLE_ENTITY,
        )
      const command = body.command
      const idempotencyKey = request.headers.get('idempotency-key') ?? undefined
      const fingerprint = idempotencyKey
        ? await processFingerprint(body)
        : undefined
      if (idempotencyKey && fingerprint) {
        await runGuarded(async () => undefined)
        const cached = registry.getIdempotent(idempotencyKey)
        if (cached) {
          if (cached.fingerprint !== fingerprint) {
            return errorJson(
              'idempotency_key_reused',
              'Idempotency-Key reused with different process parameters',
              StatusCodes.UNPROCESSABLE_ENTITY,
            )
          }
          const existing = registry.get(cached.procId)
          if (existing) {
            return Response.json(existing.view, { status: StatusCodes.OK })
          }
        }
        const pending = registry.getPendingIdempotent(idempotencyKey)
        if (pending) {
          if (pending.fingerprint !== fingerprint) {
            return errorJson(
              'idempotency_key_reused',
              'Idempotency-Key reused with different process parameters',
              StatusCodes.UNPROCESSABLE_ENTITY,
            )
          }
          return Response.json((await pending.promise).view, {
            status: StatusCodes.OK,
          })
        }
      }

      if (body.pty || body.rows != null || body.cols != null) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Interactive PTY terminals are not supported on the Cloudflare container backend',
          'pty',
          'Run commands with piped stdin/stdout via box.run() or box.spawn({ stdin: true }), or use a Hermitbox Linux host for interactive PTY sessions.',
        )
      }

      if (body.stdin && !runtime.spawn) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Process stdin piping is unavailable on this runtime',
          'stdin',
        )
      }

      const spawnTask = (async () => {
        const earlyChunks: OutputChunk[] = []
        let attached: TrackedProcess | undefined
        const onOutput = (chunk: OutputChunk) => {
          if (attached) {
            registry.pushChunk(attached, chunk)
          } else {
            earlyChunks.push(chunk)
          }
        }
        const execReq = {
          cwd: body.cwd ?? undefined,
          env: body.env,
          timeoutSeconds: body.timeout ?? undefined,
        }
        const spawn = runtime.spawn
        const started = spawn
          ? await runGuarded(async () =>
              registry.startSpawned(
                await spawn({
                  ...execReq,
                  command,
                  stdinPipe: Boolean(body.stdin),
                  onOutput,
                }),
                earlyChunks,
              ),
            )
          : await runGuarded(async () =>
              registry.start(command, execReq, (req) => runtime.exec(req)),
            )
        attached = started
        return started
      })()

      if (idempotencyKey && fingerprint) {
        registry.setPendingIdempotent(idempotencyKey, fingerprint, spawnTask)
        try {
          const started = await spawnTask
          registry.setIdempotent(idempotencyKey, fingerprint, started.view.id)
          return Response.json(started.view, { status: StatusCodes.OK })
        } finally {
          registry.clearPendingIdempotent(idempotencyKey)
        }
      }
      const started = await spawnTask
      return Response.json(started.view, { status: StatusCodes.OK })
    }

    if (
      method === 'GET' &&
      (path === '/_hermitbox/terminal' ||
        /^\/_hermitbox\/processes\/[^/]+\/terminal$/.test(path))
    ) {
      throw new ContainerBackendError(
        'unsupported_capability',
        'Interactive PTY terminals are not supported on the Cloudflare container backend',
        'pty',
        'Run commands with piped stdin/stdout via box.run() or box.spawn({ stdin: true }), or use a Hermitbox Linux host for interactive PTY sessions.',
      )
    }

    if (method === 'GET' && path === '/_hermitbox/processes') {
      return Response.json({ processes: registry.list() })
    }

    if (method === 'POST' && path === '/_hermitbox/processes/kill-all') {
      return Response.json({
        killed: await runGuarded(() => registry.killAll()),
      })
    }

    const procMatch =
      /^\/_hermitbox\/processes\/([^/]+?)(?:\/(output|wait|signal|stdin))?$/.exec(
        path,
      )
    if (procMatch) {
      const procId = decodeURIComponent(procMatch[1] ?? '')
      const action = procMatch[2]
      const proc = registry.get(procId)
      if (!proc)
        return errorJson('not_found', 'No such process', StatusCodes.NOT_FOUND)

      if (method === 'GET' && !action) {
        return Response.json(proc.view)
      }
      if (method === 'GET' && action === 'wait') {
        return Response.json(await proc.promise)
      }
      if (method === 'POST' && action === 'stdin') {
        const writeStdin = proc.writeStdin
        if (!writeStdin) {
          throw new ContainerBackendError(
            'unsupported_capability',
            'Process stdin piping was not enabled for this process',
            'stdin',
          )
        }
        const bytes = new Uint8Array(await request.arrayBuffer())
        await runGuarded(() => writeStdin(bytes))
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (method === 'DELETE' && action === 'stdin') {
        const closeStdin = proc.closeStdin
        if (!closeStdin) {
          throw new ContainerBackendError(
            'unsupported_capability',
            'Process stdin piping was not enabled for this process',
            'stdin',
          )
        }
        await runGuarded(() => closeStdin())
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (method === 'POST' && action === 'signal') {
        if (!proc.view.running) {
          return new Response(null, { status: StatusCodes.NO_CONTENT })
        }
        const signalProcess = proc.signal
        if (!signalProcess) {
          throw new ContainerBackendError(
            'unsupported_capability',
            'Process signaling is unavailable on this runtime',
            'signal',
          )
        }
        const { signal } = (await request.json()) as { signal?: string }
        await runGuarded(() => signalProcess(signal ?? 'TERM'))
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (method === 'GET' && action === 'output') {
        const encoder = new TextEncoder()
        let unsubscribe: (() => void) | undefined
        let closed = false
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const sendLine = (obj: unknown) => {
              if (closed) return
              controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`))
            }
            for (const chunk of proc.chunks) {
              sendLine({
                type: 'output',
                stream: chunk.stream,
                bytes: encodeBase64(chunk.bytes),
              })
            }
            if (proc.done && proc.view.result) {
              sendLine({ type: 'exit', result: proc.view.result })
              closed = true
              controller.close()
              return
            }
            const listener = (chunk: OutputChunk) => {
              sendLine({
                type: 'output',
                stream: chunk.stream,
                bytes: encodeBase64(chunk.bytes),
              })
            }
            proc.subscribers.add(listener)
            unsubscribe = () => proc.subscribers.delete(listener)
            void proc.promise.then((result) => {
              proc.subscribers.delete(listener)
              if (!closed) {
                sendLine({ type: 'exit', result })
                closed = true
                controller.close()
              }
            })
          },
          cancel() {
            closed = true
            unsubscribe?.()
          },
        })
        return new Response(stream, {
          status: StatusCodes.OK,
          headers: {
            'content-type': 'application/x-ndjson',
            'cache-control': 'no-cache',
          },
        })
      }
    }

    if (path === '/_hermitbox/files/content') {
      const target = resolveSandboxPath(url.searchParams.get('path') ?? '')
      if (method === 'GET') {
        const bytes = await runtime.files.readFile(target)
        return new Response(new Uint8Array(bytes).buffer, {
          status: StatusCodes.OK,
          headers: { 'content-type': 'application/octet-stream' },
        })
      }
      if (method === 'PUT') {
        const bytes = new Uint8Array(await request.arrayBuffer())
        await runGuarded(() => runtime.files.writeFile(target, bytes))
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (method === 'DELETE') {
        await runGuarded(() => runtime.files.removeFile(target))
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
    }

    if (method === 'GET' && path === '/_hermitbox/files/stat') {
      const target = resolveSandboxPath(url.searchParams.get('path') ?? '')
      return Response.json(await runtime.files.stat(target))
    }

    if (method === 'GET' && path === '/_hermitbox/files/list') {
      const target = resolveSandboxPath(url.searchParams.get('path') ?? '.')
      return Response.json({ files: await runtime.files.list(target) })
    }

    if (method === 'POST' && path === '/_hermitbox/files/mkdir') {
      const body = (await request.json()) as { path: string }
      await runGuarded(() => runtime.files.mkdir(resolveSandboxPath(body.path)))
      return new Response(null, { status: StatusCodes.NO_CONTENT })
    }

    if (method === 'POST' && path === '/_hermitbox/files/move') {
      const body = (await request.json()) as { from: string; to: string }
      await runGuarded(() =>
        runtime.files.move(
          resolveSandboxPath(body.from),
          resolveSandboxPath(body.to),
        ),
      )
      return new Response(null, { status: StatusCodes.NO_CONTENT })
    }

    if (method === 'GET' && path === '/_hermitbox/ports') {
      return Response.json({ ports: (await runtime.ports?.()) ?? [] })
    }
    if (method === 'POST' && path === '/_hermitbox/ports') {
      const body = (await request.json()) as { port: number }
      const exposePort = runtime.exposePort
      if (!exposePort) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Dynamic port exposure requires declared ports at sandbox creation on Cloudflare Containers',
          'ports',
        )
      }
      return Response.json(await runGuarded(() => exposePort(body.port)))
    }
    const deletePort = /^\/_hermitbox\/ports\/(\d+)$/.exec(path)
    if (method === 'DELETE' && deletePort) {
      const unexposePort = runtime.unexposePort
      if (!unexposePort) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Dynamic port unexposure is unavailable on Cloudflare Containers; declared public ports remain fixed for the sandbox lifetime',
          'ports',
        )
      }
      await runGuarded(() => unexposePort(Number(deletePort[1])))
      return new Response(null, { status: StatusCodes.NO_CONTENT })
    }

    return errorJson(
      'not_found',
      'No such agent endpoint',
      StatusCodes.NOT_FOUND,
    )
  } catch (error) {
    return mapFileError(error)
  }
}
