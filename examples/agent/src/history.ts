// SPDX-License-Identifier: AGPL-3.0-only
import type { ModelMessage } from 'ai'

/**
 * The conversation the model is given back: whole turns from the newest,
 * within `budget` bytes of JSON, starting at a user message so no tool
 * exchange is cut in half. A turn larger than the budget is dropped.
 */
export function trimmed(
  messages: ModelMessage[],
  budget: number,
): ModelMessage[] {
  const encoder = new TextEncoder()
  let bytes = 0
  let start = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    bytes += encoder.encode(JSON.stringify(messages[i])).length
    if (bytes > budget) break
    if (messages[i].role === 'user') start = i
  }
  return messages.slice(start)
}
