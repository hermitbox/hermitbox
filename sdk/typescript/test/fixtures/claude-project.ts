// SPDX-License-Identifier: Apache-2.0
/** Only the model is scripted. The example starts the installed Claude CLI and serves its real MCP tool. */
import assert from 'node:assert/strict'
import type {
  MessageCreateParamsStreaming,
  RawContentBlockDeltaEvent,
  RawContentBlockStartEvent,
  RawMessageStreamEvent,
  Usage,
} from '@anthropic-ai/sdk/resources/messages'
import { readProject } from '../../../../examples/ai-claude/read-project.ts'
import { readableBox } from '../ai-box.ts'

const file = 'Notes from the owned project'
const tool = 'mcp__hermitbox__sandbox_read'
const callId = 'toolu_project_fixture'

function message(model: MessageCreateParamsStreaming['model'], read: boolean) {
  const usage: Usage = {
    input_tokens: 5,
    output_tokens: 0,
    output_tokens_details: null,
    cache_creation: null,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    inference_geo: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
  }
  const block: RawContentBlockStartEvent['content_block'] = read
    ? {
        type: 'tool_use',
        id: callId,
        name: tool,
        input: {},
        caller: { type: 'direct' },
      }
    : { type: 'text', text: '', citations: null }
  const delta: RawContentBlockDeltaEvent['delta'] = read
    ? {
        type: 'input_json_delta',
        partial_json: JSON.stringify({ path: 'notes.txt' }),
      }
    : { type: 'text_delta', text: 'Notes ready.' }
  const frames: RawMessageStreamEvent[] = [
    {
      type: 'message_start',
      message: {
        id: read ? 'msg_read' : 'msg_done',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        container: null,
        diagnostics: null,
        stop_details: null,
        usage,
      },
    },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: {
        stop_reason: read ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        stop_details: null,
        container: null,
      },
      usage: { ...usage, output_tokens: 8 },
    },
    { type: 'message_stop' },
  ]
  return new Response(
    frames
      .map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`)
      .join(''),
    {
      headers: { 'Content-Type': 'text/event-stream' },
    },
  )
}

let turns = 0
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    assert.equal(req.method, 'POST')
    assert.equal(new URL(req.url).pathname, '/v1/messages')
    const body: MessageCreateParamsStreaming = await req.json()
    assert.deepEqual(
      body.tools?.flatMap((t) =>
        'name' in t && t.name.startsWith('mcp__') ? [t.name] : [],
      ),
      [tool],
    )
    const blocks = body.messages.flatMap((m) =>
      m.role === 'user' && Array.isArray(m.content) ? m.content : [],
    )
    if (++turns === 1) {
      assert.ok(
        blocks.some((b) => b.type === 'text' && b.text === 'Read notes.txt.'),
      )
      return message(body.model, true)
    }
    assert.equal(turns, 2)
    const result = blocks.find(
      (b) => b.type === 'tool_result' && b.tool_use_id === callId,
    )
    assert.ok(result?.type === 'tool_result')
    assert.deepEqual(result.content, [
      { type: 'text', text: JSON.stringify({ text: file }) },
    ])
    return message(body.model, false)
  },
})

process.env.ANTHROPIC_BASE_URL = server.url.origin
const { box, paths } = await readableBox(file)
const session = readProject(box)
const timeout = setTimeout(() => session.close(), 20_000)
try {
  const replies = []
  for await (const frame of session) {
    if (
      frame.type === 'result' &&
      frame.subtype === 'success' &&
      !frame.is_error
    )
      replies.push(frame.result)
  }
  assert.deepEqual(replies, ['Notes ready.'])
  assert.equal(turns, 2)
  assert.deepEqual(paths, ['project/notes.txt'])
} finally {
  clearTimeout(timeout)
  session.close()
  server.stop(true)
}
