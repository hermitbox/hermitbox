// SPDX-License-Identifier: Apache-2.0
/** The types of `words.js`, for the tests that import it. */

export function took(ms: number): string
export function agoText(ms: number): string
export function splitVerb(data: string): {
  cwd: string
  name: string
  args: string[]
}
