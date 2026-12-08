// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tells an edge's held route ask (`edge-api.ts`) that a sandbox's state or handle changed in this
 * control instance, so the edge gets the new list as soon as it exists instead of at its next ask.
 *
 * Not for other control instances: an ask held on another one still ends at its wait, and the
 * edge asks again at once, so a change there reaches it no later than it did before asks waited.
 */
export class RouteChanges {
  #generation = 0
  readonly #waiters = new Set<() => void>()

  /** How many changes this instance has seen. */
  get generation(): number {
    return this.#generation
  }

  changed(): void {
    this.#generation++
    for (const wake of this.#waiters) wake()
  }

  /** Whether a change came after the `seen` generation before `deadline` (a `Date.now()`) or `signal`. */
  async after(
    seen: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.#generation > seen) return true
    const left = deadline - Date.now()
    if (left <= 0 || signal?.aborted) return false
    return await new Promise<boolean>((resolve) => {
      const done = (changed: boolean) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', aborted)
        this.#waiters.delete(wake)
        resolve(changed)
      }
      const wake = () => done(true)
      const aborted = () => done(false)
      const timer = setTimeout(aborted, left)
      this.#waiters.add(wake)
      signal?.addEventListener('abort', aborted, { once: true })
    })
  }
}
