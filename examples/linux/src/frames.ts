// SPDX-License-Identifier: Apache-2.0
/**
 * What the page and the Worker say to each other over a machine's terminal socket, and how a
 * page's frame becomes a frame for the sandbox's agent. The page sends keystrokes, its size, and
 * `open` to start the shell without typing into it (its first prompt is then the only one). The
 * Worker passes the agent's output through unchanged and adds `linux` frames for what it did: a
 * wake on a keystroke with its time, a machine replaced by a rewind, a refusal. Anything else the
 * page sends is dropped, so a page can never reach an agent verb the demo doesn't offer.
 *
 * Not for the verbs themselves (`session.ts`).
 */

/** The largest keystroke frame the Worker forwards; a paste longer than this is cut. */
export const MAX_STDIN_CHARS = 4096
const MAX_COLS = 400
const MAX_ROWS = 200

export type PageFrame =
  | { type: 'stdin'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'open' }

export type AgentFrame =
  | { type: 'stdin'; bytes: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'signal'; signal: string }

/** A terminal's shell outlives its socket, and an open shell holds a stop until the grace period
 * ends: the Worker hangs it up, as closing a terminal window does, before it lets go. The name is
 * one the agent's terminal reads (`signal_number` in agent/src/server.rs). */
export const HANG_UP: AgentFrame = { type: 'signal', signal: 'HUP' }

export type LinuxFrame = {
  type: 'linux'
  event: 'waking' | 'woke' | 'slept' | 'full' | 'replaced' | 'changed' | 'error'
  ms?: number
  message?: string
  /** How a wake came back: `resumed` with its memory, or `booted` from its files. */
  tier?: string
}

/** Reads a page's frame, or `undefined` for anything the demo doesn't forward. */
export function readPageFrame(text: unknown): PageFrame | undefined {
  if (typeof text !== 'string') return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const frame = value as Record<string, unknown>
  if (frame.type === 'open') return { type: 'open' }
  if (frame.type === 'stdin' && typeof frame.data === 'string')
    return { type: 'stdin', data: frame.data.slice(0, MAX_STDIN_CHARS) }
  if (
    frame.type === 'resize' &&
    Number.isInteger(frame.cols) &&
    Number.isInteger(frame.rows)
  )
    return {
      type: 'resize',
      cols: Math.min(Math.max(frame.cols as number, 1), MAX_COLS),
      rows: Math.min(Math.max(frame.rows as number, 1), MAX_ROWS),
    }
  return undefined
}

/** The agent's terminal takes stdin as base64 bytes, as the SDK's `Terminal` sends it. */
export function toAgent(
  frame: Exclude<PageFrame, { type: 'open' }>,
): AgentFrame {
  if (frame.type === 'resize') return frame
  const bytes = new TextEncoder().encode(frame.data)
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return { type: 'stdin', bytes: btoa(text) }
}
