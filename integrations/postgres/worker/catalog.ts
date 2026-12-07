// SPDX-License-Identifier: Apache-2.0
/** The database Worker's one record of its databases: each name, its generation, when it was
 * made and what it was forked from. A Durable Object of its own, so a name is taken once across
 * every request. The generation names the database's object (`index.ts`), so a name made again
 * is a new object, and a request that looked up an earlier one can neither reach nor release the
 * new one. */
import { DurableObject } from 'cloudflare:workers'

export type Entry = {
  name: string
  generation: string
  createdAt: string
  forkOf: string | null
}

export class Catalog extends DurableObject<object> {
  #table() {
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS databases (name TEXT PRIMARY KEY, generation TEXT NOT NULL, created_at TEXT NOT NULL, fork_of TEXT)',
    )
    return this.ctx.storage.sql
  }

  async list(): Promise<Entry[]> {
    return this.#table()
      .exec(
        'SELECT name, generation, created_at, fork_of FROM databases ORDER BY name',
      )
      .toArray()
      .map((row) => ({
        name: String(row.name),
        generation: String(row.generation),
        createdAt: String(row.created_at),
        forkOf: row.fork_of === null ? null : String(row.fork_of),
      }))
  }

  async get(name: string): Promise<Entry | undefined> {
    return (await this.list()).find((entry) => entry.name === name)
  }

  /** Takes `name` with a new generation and gives it back, or says it is taken. */
  async claim(
    name: string,
    forkOf: string | null,
  ): Promise<string | undefined> {
    const sql = this.#table()
    if (
      sql.exec('SELECT 1 FROM databases WHERE name = ?', name).toArray().length
    )
      return undefined
    const generation = crypto.randomUUID()
    sql.exec(
      'INSERT INTO databases VALUES (?, ?, ?, ?)',
      name,
      generation,
      new Date().toISOString(),
      forkOf,
    )
    return generation
  }

  /** Frees `name`, only while it is still the generation the caller looked up. */
  async release(name: string, generation: string): Promise<void> {
    this.#table().exec(
      'DELETE FROM databases WHERE name = ? AND generation = ?',
      name,
      generation,
    )
  }
}
