// SPDX-License-Identifier: Apache-2.0
/** `ctx.storage`'s SQL and transactions over bun:sqlite, for tests. */
import { Database } from 'bun:sqlite'
import type { Store } from '../src/pages.ts'

export function memoryStore(): Store & { db: Database } {
  const db = new Database(':memory:')
  return {
    db,
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.query(query).all(...(bindings as [])) as Record<
        string,
        unknown
      >[]
      const fixed = rows.map((row) => {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(row))
          out[k] = v instanceof Uint8Array ? v.slice().buffer : v
        return out
      })
      return Object.assign(fixed[Symbol.iterator].bind(fixed) as never, {
        [Symbol.iterator]: () => fixed[Symbol.iterator](),
        toArray: () => fixed,
      })
    },
    transaction(body: () => void) {
      db.transaction(body)()
    },
  }
}
