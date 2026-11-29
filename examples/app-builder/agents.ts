// SPDX-License-Identifier: Apache-2.0
/** Which coding agent builds the app, how it is put into a project's sandbox, and how its output
 * becomes the steps the page shows. A real agent comes from Hermitbox's coding-agent catalog and
 * runs inside the sandbox with the person's own key; the scripted agent needs none. Not for
 * running turns or keeping history (project.ts). */
import type { Sandbox } from 'hermitbox'
import { codingAgentTask, installCodingAgent } from 'hermitbox/coding-agents'
import scripted from './sandbox/scripted-agent.mjs' with { type: 'text' }

export type AgentName = 'scripted' | 'claude' | 'codex'
/** One thing the agent did, as the page shows it. */
export type Step =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail: string }
  | { kind: 'done'; text: string; failed: boolean }

/** The keys each agent signs in with. They go to the agent's run alone, never to a file. */
const KEYS: Record<AgentName, readonly string[]> = {
  scripted: [],
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
}

/** APP_BUILDER_AGENT names one; otherwise the first whose key is set, else the scripted one. */
export function chooseAgent(env: Record<string, string | undefined>) {
  const named = env.APP_BUILDER_AGENT as AgentName | undefined
  if (named && !(named in KEYS))
    throw new Error(
      `APP_BUILDER_AGENT is one of ${Object.keys(KEYS).join(', ')}`,
    )
  const agent =
    named ??
    (['claude', 'codex'] as const).find((name) =>
      KEYS[name].some((key) => env[key]),
    ) ??
    'scripted'
  const keys = Object.fromEntries(
    KEYS[agent].flatMap((key) => (env[key] ? [[key, env[key]]] : [])),
  )
  if (agent !== 'scripted' && !Object.keys(keys).length)
    throw new Error(`${agent} needs one of ${KEYS[agent].join(', ')}`)
  return { agent, keys }
}

const SCRIPTED = '.app-builder/scripted-agent.mjs'

/** Put the agent into the sandbox, once per sandbox; a fork carries it already. */
export async function installAgent(box: Sandbox, agent: AgentName) {
  if (agent === 'scripted') {
    await box.files.mkdir('.app-builder')
    await box.write(SCRIPTED, scripted)
    return
  }
  await installCodingAgent(box, agent)
}

/** The command that gives the agent one request, and the environment it runs with. */
export function agentTurn(
  agent: AgentName,
  prompt: string,
  keys: Record<string, string>,
) {
  if (agent === 'scripted')
    return { command: ['node', SCRIPTED, prompt], env: {} }
  const task = codingAgentTask(agent, prompt)
  return { command: task.command, env: { ...task.env, ...keys } }
}

type Content = { type: string; text?: string; name?: string; input?: unknown }
function brief(input: unknown) {
  if (!input || typeof input !== 'object') return ''
  const fields = input as Record<string, unknown>
  const value =
    fields.file_path ?? fields.path ?? fields.command ?? fields.pattern ?? ''
  return String(value).slice(0, 200)
}

/** Read one line of the agent's output: Claude Code's stream-json, which the scripted agent also
 * prints, or Codex's exec events. A line that is neither is shown as it is. */
export function readStep(line: string): Step[] {
  let event: Record<string, unknown>
  try {
    event = JSON.parse(line)
  } catch {
    return line.trim() ? [{ kind: 'text', text: line }] : []
  }
  if (event.type === 'assistant') {
    const content = (event.message as { content?: Content[] })?.content ?? []
    return content.flatMap((part): Step[] =>
      part.type === 'text' && part.text
        ? [{ kind: 'text', text: part.text }]
        : part.type === 'tool_use'
          ? [
              {
                kind: 'tool',
                name: part.name ?? 'tool',
                detail: brief(part.input),
              },
            ]
          : [],
    )
  }
  if (event.type === 'result')
    return [
      {
        kind: 'done',
        text: String(event.result ?? ''),
        failed: event.is_error === true,
      },
    ]
  if (event.type === 'item.completed') {
    const item = event.item as Record<string, unknown>
    if (item.type === 'agent_message')
      return [{ kind: 'text', text: String(item.text ?? '') }]
    if (item.type === 'command_execution')
      return [
        { kind: 'tool', name: 'Bash', detail: String(item.command ?? '') },
      ]
    if (item.type === 'file_change')
      return [
        {
          kind: 'tool',
          name: 'Edit',
          detail: JSON.stringify(item.changes ?? ''),
        },
      ]
    return []
  }
  if (event.type === 'turn.completed')
    return [{ kind: 'done', text: 'Done.', failed: false }]
  if (event.type === 'error' || event.type === 'turn.failed')
    return [
      { kind: 'done', text: String(event.message ?? 'Failed'), failed: true },
    ]
  return []
}
