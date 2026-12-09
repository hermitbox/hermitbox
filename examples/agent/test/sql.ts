/** `ctx.storage.sql`'s shape over bun:sqlite, for tests. */
import { Database } from 'bun:sqlite'

/** The part of `SqlStorage` the demo's objects use. */
export type Sql = Pick<SqlStorage, 'exec'>

export function memorySql(): Sql {
  const db = new Database(':memory:')
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.query(query).all(...(bindings as [])) as Record<
        string,
        unknown
      >[]
      const fixed = rows.map((row) => {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(row)) {
          out[k] = v instanceof Uint8Array ? v.slice().buffer : v
        }
        return out
      })
      return Object.assign(fixed[Symbol.iterator].bind(fixed) as never, {
        [Symbol.iterator]: () => fixed[Symbol.iterator](),
        toArray: () => fixed,
        one: () => {
          if (fixed.length !== 1) throw new Error('expected exactly one row')
          return fixed[0]
        },
      })
    },
  } as Sql
}
