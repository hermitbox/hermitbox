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
import type { SpawnedContainerProcess } from './sandbox-exec.ts'
import { encodeBase64 } from './tokens.ts'

type AgentProcess = components['schemas']['AgentProcess']
type AgentResult = components['schemas']['AgentResult']

export const SANDBOX_DATA_DIR = '/data'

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
  output: { stdout: string; stderr: string }
  promise: Promise<AgentResult>
  signal?(sig: string): Promise<void>
}

export type AgentRuntime = {
  exec(request: ContainerExecRequest): Promise<ContainerExecResult>
  spawn?(request: ContainerExecRequest): Promise<SpawnedContainerProcess>
  files: ContainerFileBridge
  ports?(): Promise<AgentPortView[]>
  exposePort?(port: number): Promise<AgentPortView>
  unexposePort?(port: number): Promise<void>
}

export class ProcessRegistry {
  private readonly processes = new Map<string, TrackedProcess>()
  private nextPid = 100

  list(): AgentProcess[] {
    return [...this.processes.values()].map((item) => item.view)
  }

  get(id: string): TrackedProcess | undefined {
    return this.processes.get(id)
  }

  private createEntry(
    runPromise: Promise<ContainerExecResult>,
    pidOverride?: number,
    signal?: (sig: string) => Promise<void>,
  ): TrackedProcess {
    const id = crypto.randomUUID()
    const pid = pidOverride ?? this.nextPid++
    const entry: TrackedProcess = {
      view: { id, pid, running: true, result: null },
      output: { stdout: '', stderr: '' },
      signal,
      promise: Promise.resolve({
        code: 0,
        durationMs: 0,
        killed: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      }),
    }
    entry.promise = runPromise
      .then((res) => {
        const result: AgentResult = {
          code: res.code,
          durationMs: res.durationMs,
          killed: res.killed,
          timedOut: res.timedOut,
          stdoutTruncated: false,
          stderrTruncated: false,
        }
        entry.output = { stdout: res.stdout, stderr: res.stderr }
        entry.view = { id, pid, running: false, result }
        return result
      })
      .catch((error) => {
        const msg = error instanceof Error ? error.message : String(error)
        const result: AgentResult = {
          code: 1,
          durationMs: 0,
          killed: false,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        }
        entry.output = { stdout: '', stderr: msg }
        entry.view = { id, pid, running: false, result }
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

  startSpawned(handle: SpawnedContainerProcess): TrackedProcess {
    return this.createEntry(handle.promise, handle.pid, handle.signal)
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
    return errorJson(
      error.code,
      error.message,
      error.code === 'not_found'
        ? StatusCodes.NOT_FOUND
        : StatusCodes.BAD_REQUEST,
    )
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

export async function handleAgentRequest(
  request: Request,
  runtime: AgentRuntime,
  registry: ProcessRegistry,
): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()

  try {
    if (method === 'GET' && path === '/_hermitbox/health') {
      return Response.json({
        ok: true,
        apiVersion: SDK_DEFAULTS.agentVersion,
      })
    }

    if (method === 'POST' && path === '/_hermitbox/processes') {
      const body = (await request.json()) as {
        command?: string | string[]
        cwd?: string | null
        env?: Record<string, string>
        timeout?: number | null
      }
      if (
        !body.command ||
        (Array.isArray(body.command) && !body.command.length)
      )
        return errorJson(
          'invalid_request',
          'command is required',
          StatusCodes.UNPROCESSABLE_ENTITY,
        )
      const execReq = {
        cwd: body.cwd ?? undefined,
        env: body.env,
        timeoutSeconds: body.timeout ?? undefined,
      }
      const started = runtime.spawn
        ? registry.startSpawned(
            await runtime.spawn({ ...execReq, command: body.command }),
          )
        : registry.start(body.command, execReq, (req) => runtime.exec(req))
      return Response.json(started.view, { status: StatusCodes.OK })
    }

    if (method === 'GET' && path === '/_hermitbox/processes') {
      return Response.json({ processes: registry.list() })
    }

    if (method === 'POST' && path === '/_hermitbox/processes/kill-all') {
      return Response.json({ killed: await registry.killAll() })
    }

    const procMatch =
      /^\/_hermitbox\/processes\/([^/]+?)(?:\/(output|wait|signal))?$/.exec(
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
      if (method === 'POST' && action === 'signal') {
        if (!proc.view.running) {
          return new Response(null, { status: StatusCodes.NO_CONTENT })
        }
        if (!proc.signal) {
          throw new ContainerBackendError(
            'unsupported_capability',
            'Process signaling is unavailable on this runtime',
            'signal',
          )
        }
        const { signal } = (await request.json()) as { signal?: string }
        await proc.signal(signal ?? 'TERM')
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (method === 'GET' && action === 'output') {
        const result = await proc.promise
        const encoder = new TextEncoder()
        const lines: string[] = []
        if (proc.output.stdout) {
          lines.push(
            JSON.stringify({
              type: 'output',
              stream: 'stdout',
              bytes: encodeBase64(encoder.encode(proc.output.stdout)),
            }),
          )
        }
        if (proc.output.stderr) {
          lines.push(
            JSON.stringify({
              type: 'output',
              stream: 'stderr',
              bytes: encodeBase64(encoder.encode(proc.output.stderr)),
            }),
          )
        }
        lines.push(JSON.stringify({ type: 'exit', result }))
        return new Response(`${lines.join('\n')}\n`, {
          status: StatusCodes.OK,
          headers: { 'content-type': 'application/x-ndjson' },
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
        await runtime.files.writeFile(target, bytes)
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      if (method === 'DELETE') {
        await runtime.files.removeFile(target)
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
      await runtime.files.mkdir(resolveSandboxPath(body.path))
      return new Response(null, { status: StatusCodes.NO_CONTENT })
    }

    if (method === 'POST' && path === '/_hermitbox/files/move') {
      const body = (await request.json()) as { from: string; to: string }
      await runtime.files.move(
        resolveSandboxPath(body.from),
        resolveSandboxPath(body.to),
      )
      return new Response(null, { status: StatusCodes.NO_CONTENT })
    }

    if (method === 'GET' && path === '/_hermitbox/ports') {
      return Response.json({ ports: (await runtime.ports?.()) ?? [] })
    }
    if (method === 'POST' && path === '/_hermitbox/ports') {
      const body = (await request.json()) as { port: number }
      if (!runtime.exposePort)
        return errorJson(
          'unsupported',
          'Dynamic port exposure requires declared Worker ports',
          StatusCodes.NOT_IMPLEMENTED,
        )
      return Response.json(await runtime.exposePort(body.port))
    }
    const deletePort = /^\/_hermitbox\/ports\/(\d+)$/.exec(path)
    if (method === 'DELETE' && deletePort) {
      await runtime.unexposePort?.(Number(deletePort[1]))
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
