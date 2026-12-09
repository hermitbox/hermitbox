// SPDX-License-Identifier: Apache-2.0
/**
 * What the page and the Worker say to each other over a terminal socket, and how a page's frame
 * becomes a frame for the computer's agent. The page sends keystrokes, its size, `open` to start
 * the shell (waking the computer first when it sleeps) without typing into it, and `prompt` for a
 * fresh prompt; the Worker passes the agent's output through unchanged and adds `box` frames for
 * what it did (a wake, with its time and how long the computer slept). Anything else the page sends
 * is dropped, so a page can never reach an agent verb the demo doesn't offer.
 */

/** The largest keystroke frame the Worker forwards; a paste longer than this is cut. */
export const MAX_STDIN_CHARS = 4096
const MAX_COLS = 400
const MAX_ROWS = 200

export type PageFrame =
  | { type: 'stdin'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'open' }
  | { type: 'prompt' }

export type AgentFrame =
  | { type: 'stdin'; bytes: string }
  | { type: 'resize'; cols: number; rows: number }

export type BoxFrame = {
  type: 'box'
  event:
    | 'woke'
    /** The computer was already awake; `byUrl` when a visit to a served URL woke it while
     * nobody had the page open. */
    | 'awake'
    | 'slept'
    | 'waking'
    | 'closed'
    | 'replaced'
    | 'error'
    /** Every computer the demo runs at once is awake; `details` says how many. */
    | 'full'
    /** An Enter is on its way to the open shell for a fresh prompt. */
    | 'enter'
  ms?: number
  message?: string
  /** How a wake came back: `resumed` with its memory, or `booted` from its files. */
  tier?: string
  /** How long the computer slept before this wake, in milliseconds. */
  asleepMs?: number
  byUrl?: boolean
  details?: unknown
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
  if (frame.type === 'prompt') return { type: 'prompt' }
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
  frame: Exclude<PageFrame, { type: 'open' } | { type: 'prompt' }>,
): AgentFrame {
  if (frame.type === 'resize') return frame
  const bytes = new TextEncoder().encode(frame.data)
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return { type: 'stdin', bytes: btoa(text) }
}
