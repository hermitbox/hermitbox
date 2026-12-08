// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Existing public exec and log records are adapted from the direct agent through the edge, and
 * a sandbox's logs while it doesn't run from its stored logbook, without waking it. Durable exec
 * outcomes remain in control; direct SDK requests bypass control. */
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { StatusCodes } from 'http-status-codes'
import type { z } from 'zod'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import type { components } from '../../sdk/typescript/src/generated/api.ts'
import { decodeLogFrames } from '../../sdk/typescript/src/logs.ts'
import type { Agents } from './agents.ts'
import type { Exec, execEvent } from './api-schemas.ts'
import { SECOND_MS } from './durations.ts'
import { responseEvents } from './exec-events.ts'
import { agentSchema } from './node-contract.ts'
import { claimExec, complete, operation } from './operations.ts'
import { SandboxError } from './sandboxes.ts'
import { SDK_DEFAULTS } from './sdk-defaults.ts'
import type { ExecResponse } from './wire.ts'

type AgentEvent = components['schemas']['AgentEvent']
type Frame = components['schemas']['AgentLogFrame']
const eventSchema = agentSchema('Event'),
  frameSchema = agentSchema('Frame')

async function* frames(response: Response): AsyncGenerator<unknown> {
  for await (const line of lines(response)) yield JSON.parse(line)
}

/** A response's non-empty lines, each at most twice the agent's capture bound. */
async function* lines(response: Response): AsyncGenerator<string> {
  if (!response.ok || !response.body)
    throw new SandboxError('operation_unknown', 'Agent request failed')
  const reader = response.body.getReader(),
    decoder = new TextDecoder()
  let pending = ''
  try {
    while (true) {
      const next = await reader.read()
      pending += decoder.decode(next.value, { stream: !next.done })
      // The bound is on one line: a read may carry many whole ones.
      let start = 0
      let end = pending.indexOf('\n')
      while (end >= 0) {
        if (end - start > 2 * SDK_DEFAULTS.captureBytes) break
        const line = pending.slice(start, end)
        if (line) yield line
        start = end + 1
        end = pending.indexOf('\n', start)
      }
      pending = pending.slice(start)
      if (
        (end >= 0 ? end - start : pending.length) >
        2 * SDK_DEFAULTS.captureBytes
      )
        throw new SandboxError(
          'operation_unknown',
          'Agent frame exceeded its bound',
        )
      if (next.done) {
        if (pending.trim()) yield pending
        return
      }
    }
  } finally {
    await reader.cancel().catch(
      () =>
        // Stream cancellation on downstream close is best-effort.
        undefined,
    )
    reader.releaseLock()
  }
}

export class AgentForward {
  constructor(readonly agents: Agents) {}
  async exec(
    id: string,
    project: string,
    body: Exec,
    key: string | undefined,
    signal: AbortSignal,
    requestUrl: string,
  ): Promise<AsyncIterable<z.infer<typeof execEvent>>> {
    const { boxes } = this.agents,
      db = boxes.db
    const row = await boxes.record(id, project)
    if (row.state !== 'running')
      throw new SandboxError('not_running', 'Sandbox is not running')
    const op = await operation(db, project, `exec:${id}`, key, body)
    if (op.response) return responseEvents(op.response as ExecResponse)
    if (key) await claimExec(db, op.id, id)
    else await boxes.touch(id)
    const credential = await this.agents.controlToken(id, project, requestUrl)
    const abort = AbortSignal.any([
      signal,
      AbortSignal.timeout((body.timeout + 5) * SECOND_MS),
    ])
    const headers = {
      authorization: `Bearer ${credential.token}`,
      'content-type': 'application/json',
      'idempotency-key': key ? op.id : randomUUID(),
    }
    const start = await this.agents.request(
      credential.url,
      '/_hermitbox/processes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          command: body.command,
          env: body.env,
          timeout: body.timeout,
        }),
        signal: abort,
        redirect: 'manual',
      },
    )
    if (start.status !== StatusCodes.CREATED)
      throw new SandboxError(
        'operation_unknown',
        'Agent did not confirm command start',
      )
    const view = agentSchema('View').parse(
      await start.json(),
    ) as components['schemas']['AgentProcess']
    const response = await this.agents.request(
      credential.url,
      `/_hermitbox/processes/${encodeURIComponent(view.id)}/output`,
      {
        headers: { authorization: headers.authorization },
        signal: abort,
        redirect: 'manual',
      },
    )
    return (async function* () {
      const result: ExecResponse = {
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        exitCode: null,
        timedOut: false,
        killed: false,
        durationMs: 0,
      }
      const decoders = {
        stdout: new StringDecoder('utf8'),
        stderr: new StringDecoder('utf8'),
      }
      let exited = false
      for await (const raw of frames(response)) {
        const event = eventSchema.parse(raw) as AgentEvent
        if (event.type === 'output') {
          if (event.stream !== 'stdout' && event.stream !== 'stderr')
            throw new SandboxError(
              'operation_unknown',
              'Unknown agent output stream',
            )
          const data = decoders[event.stream].write(
            Buffer.from(event.bytes, 'base64'),
          )
          const room = Math.max(
            0,
            SDK_DEFAULTS.captureBytes - result[event.stream].length,
          )
          result[event.stream] += data.slice(0, room)
          if (data.length > room) result[`${event.stream}Truncated`] = true
          if (data)
            yield {
              type: event.stream,
              data,
              truncated: result[`${event.stream}Truncated`],
            } as const
        } else if (event.type === 'truncated') {
          result.stdoutTruncated = true
          result.stderrTruncated = true
          for (const type of ['stdout', 'stderr'] as const)
            yield { type, data: '', truncated: true }
        } else {
          for (const type of ['stdout', 'stderr'] as const) {
            const data = decoders[type].end()
            if (data) {
              result[type] += data
              yield { type, data, truncated: result[`${type}Truncated`] }
            }
          }
          Object.assign(result, {
            exitCode: event.result.code,
            timedOut: event.result.timedOut,
            killed: event.result.killed,
            durationMs: event.result.durationMs,
          })
          result.stdoutTruncated ||= event.result.stdoutTruncated
          result.stderrTruncated ||= event.result.stderrTruncated
          if (key) await complete(db, op.id, result)
          exited = true
          yield {
            type: 'exit',
            code: result.exitCode,
            timedOut: result.timedOut,
            killed: result.killed,
            durationMs: result.durationMs,
          } as const
        }
      }
      if (!exited)
        throw new SandboxError(
          'operation_unknown',
          'Agent output ended without a result',
        )
    })()
  }

  async *logs(
    id: string,
    project: string,
    query: URLSearchParams,
    signal: AbortSignal,
    requestUrl: string,
  ) {
    const options = {
      follow: query.get('follow') === 'true',
      since: query.get('since') ?? undefined,
      tail: query.has('tail') ? Number(query.get('tail')) : undefined,
    }
    if ((await this.agents.boxes.record(id, project)).state !== 'running') {
      // Reading must not wake it: the agent's logbook is in the data directory, which the node
      // serves without starting compute. Nothing is written while it doesn't run, so the
      // stored lines are all there is, and the stream ends after them.
      for await (const line of decodeLogFrames(
        this.logbook(id, project, signal),
        { ...options, follow: false },
      ))
        yield JSON.stringify(line)
      return
    }
    const credential = await this.agents.controlToken(id, project, requestUrl),
      follow = options.follow
    const response = await this.agents.request(
      credential.url,
      `/_hermitbox/logs?${new URLSearchParams({ follow: String(follow) })}`,
      {
        headers: { authorization: `Bearer ${credential.token}` },
        signal,
        redirect: 'manual',
      },
    )
    async function* checked() {
      for await (const raw of frames(response))
        yield frameSchema.parse(raw) as Frame
    }
    for await (const line of decodeLogFrames(checked(), options))
      yield JSON.stringify(line)
  }

  /** The agent's stored logbook, read through the node's file route, as the one replay frame
   * the agent itself would send for it. */
  private async *logbook(id: string, project: string, signal: AbortSignal) {
    const response = await this.agents.data(
      id,
      project,
      'content',
      'GET',
      nodeSchema['x-hermitbox-agent'].logPath,
      signal,
    )
    if (response.status === StatusCodes.NOT_FOUND) {
      await response.body?.cancel()
      return
    }
    // As the agent replays it: the newest captureBytes of chunks (its in-memory history's bound),
    // and only the lines that are chunks.
    const limit = nodeSchema['x-hermitbox-agent'].captureBytes
    const kept: Array<{ chunk: unknown; bytes: number }> = []
    let bytes = 0
    for await (const line of lines(response)) {
      let chunk: unknown
      try {
        chunk = (
          frameSchema.parse({ type: 'chunk', chunk: JSON.parse(line) }) as {
            chunk: unknown
          }
        ).chunk
      } catch {
        continue
      }
      kept.push({ chunk, bytes: line.length + 1 })
      bytes += line.length + 1
      while (bytes > limit) bytes -= kept.shift()?.bytes ?? bytes
    }
    yield frameSchema.parse({
      type: 'replay',
      chunks: kept.map((entry) => entry.chunk),
    }) as Frame
  }
}
