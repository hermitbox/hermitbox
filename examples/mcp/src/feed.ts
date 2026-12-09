// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the page shows of a URL's sandbox: one short line for each thing that happened, read from
 * the MCP calls Hermitbox's server answered (the tool, what it was asked, what came back) and
 * from what the URL's object saw of the sandbox (made, woken, asleep, resting). Plain data and
 * pure functions, so the page and the tests read the same lines.
 *
 * Not for keeping or sending them: `visitor.ts` stores the newest and sends each to the page.
 */

export type FeedEvent =
  | {
      kind: 'call'
      at: number
      tool: string
      sandbox?: string
      /** What was asked: the command, the path, the port. */
      asked: string
      /** What came back, shortened: the output, the URL, the error. */
      answer: string
      ok: boolean
      ms: number
      /** The sandbox was asleep and this call didn't wake it: files are served asleep. */
      asleep?: boolean
    }
  | { kind: 'made'; at: number; sandbox: string; ms: number }
  | {
      kind: 'woke'
      at: number
      sandbox: string
      ms: number
      /** Hermitbox's word for the wake: `booted`, `resumed` or `restored`. */
      tier?: string
    }
  | { kind: 'asleep' | 'resting' | 'deleted'; at: number; sandbox: string }

/** The most of an answer a line keeps. */
export const ANSWER_CHARS = 600
/** The most of what was asked a line keeps. */
export const ASKED_CHARS = 200

const cut = (text: string, most: number) =>
  text.length > most ? `${text.slice(0, most - 1)}…` : text

type Args = Record<string, unknown>

/** What a call asked, in a few words. */
/** `1 sandbox`, `2 sandboxes`. */
function counted(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`
}

export function asked(tool: string, args: Args): string {
  const command = args.command
  if (tool === 'sandbox_run' || tool === 'sandbox_start')
    return cut(
      Array.isArray(command)
        ? command.map(String).join(' ')
        : String(command ?? ''),
      ASKED_CHARS,
    )
  if (tool === 'sandbox_write')
    return cut(
      `${String(args.path ?? '')} (${counted(String(args.text ?? '').length, 'character')})`,
      ASKED_CHARS,
    )
  if (tool === 'sandbox_search')
    return cut(
      `${String(args.pattern ?? '')} in ${String(args.path ?? '.')}`,
      ASKED_CHARS,
    )
  if (typeof args.path === 'string') return cut(args.path, ASKED_CHARS)
  if (typeof args.port === 'number') return `port ${args.port}`
  if (typeof args.snapshot === 'string') return cut(args.snapshot, ASKED_CHARS)
  if (typeof args.image === 'string') return cut(args.image, ASKED_CHARS)
  return ''
}

/** The answer of one call, from the text Hermitbox's MCP server returned (JSON of its value). */
export function answered(tool: string, text: string, ok: boolean): string {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return cut(text, ANSWER_CHARS)
  }
  if (!ok || (value && typeof value === 'object' && 'error' in value))
    return cut(
      String((value as { error?: unknown }).error ?? text),
      ANSWER_CHARS,
    )
  if (typeof value === 'string') return cut(value, ANSWER_CHARS)
  if (value === null) return 'done'
  if (Array.isArray(value))
    return cut(
      value
        .map((entry) => {
          const item = (entry ?? {}) as Record<string, unknown>
          return typeof item.line === 'number'
            ? `${String(item.path)}:${item.line} ${String(item.text ?? '')}`
            : String(item.name ?? item.path ?? '')
        })
        .join(value.some((entry) => entry?.line) ? '\n' : '  ') || 'nothing',
      ANSWER_CHARS,
    )
  if (!value || typeof value !== 'object')
    return cut(String(value), ANSWER_CHARS)
  const record = value as Record<string, unknown>
  if (tool === 'sandbox_run') {
    const output = [record.stdout, record.stderr]
      .filter((part) => typeof part === 'string' && part)
      .join('')
    return cut(
      `exit ${String(record.code)}${output ? `\n${output}` : ''}`,
      ANSWER_CHARS,
    )
  }
  if (tool === 'sandbox_read')
    return cut(String(record.text ?? ''), ANSWER_CHARS)
  if (tool === 'sandbox_list')
    return counted(
      (record.sandboxes as unknown[] | undefined)?.length ?? 0,
      'sandbox',
      'sandboxes',
    )
  if (typeof record.id === 'string')
    return typeof record.state === 'string'
      ? `${record.id} ${record.state}`
      : record.id
  if (record.sandbox && typeof record.sandbox === 'object')
    return String((record.sandbox as { state?: string }).state ?? '')
  return cut(text, ANSWER_CHARS)
}

/** The sandbox a call names, when it names one. */
export function sandboxOf(args: Args) {
  return typeof args.id === 'string' ? args.id : undefined
}

type Rpc = {
  id?: unknown
  method?: string
  params?: { name?: string; arguments?: Args }
}
type RpcAnswer = {
  id?: unknown
  result?: { content?: { type?: string; text?: string }[]; isError?: boolean }
  error?: { message?: string }
}

/** The tool calls in a JSON-RPC body, one message or a batch. */
export function toolCalls(
  body: unknown,
): { id: unknown; tool: string; args: Args }[] {
  const messages = (Array.isArray(body) ? body : [body]) as Rpc[]
  return messages
    .filter(
      (message) => message?.method === 'tools/call' && message.params?.name,
    )
    .map((message) => ({
      id: message.id,
      tool: message.params?.name as string,
      args: message.params?.arguments ?? {},
    }))
}

/** The line for each tool call, matched by id with its answer in the response body. */
export function callEvents(
  calls: ReturnType<typeof toolCalls>,
  response: unknown,
  at: number,
  ms: number,
): FeedEvent[] {
  const answers = (
    Array.isArray(response) ? response : [response]
  ) as RpcAnswer[]
  return calls.map((call) => {
    const reply = answers.find((answer) => answer?.id === call.id)
    const ok = !!reply?.result && !reply.result.isError
    const text =
      reply?.result?.content?.find((part) => part.type === 'text')?.text ??
      reply?.error?.message ??
      ''
    return {
      kind: 'call',
      at,
      tool: call.tool,
      sandbox: sandboxOf(call.args),
      asked: asked(call.tool, call.args),
      answer: answered(call.tool, text, ok),
      ok,
      ms,
    }
  })
}
