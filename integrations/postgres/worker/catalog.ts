// SPDX-License-Identifier: Apache-2.0
/** The database Worker's one record of its databases: each name, when it was made and what it
 * was forked from. A Durable Object of its own, so a name is taken once across every request. */
import { DurableObject } from 'cloudflare:workers'

export type Entry = { name: string; createdAt: string; forkOf: string | null }

export class Catalog extends DurableObject<object> {
  #table() {
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS databases (name TEXT PRIMARY KEY, created_at TEXT NOT NULL, fork_of TEXT)',
    )
    return this.ctx.storage.sql
  }

  async list(): Promise<Entry[]> {
    return this.#table()
      .exec('SELECT name, created_at, fork_of FROM databases ORDER BY name')
      .toArray()
      .map((row) => ({
        name: String(row.name),
        createdAt: String(row.created_at),
        forkOf: row.fork_of === null ? null : String(row.fork_of),
      }))
  }

  async get(name: string): Promise<Entry | undefined> {
    return (await this.list()).find((entry) => entry.name === name)
  }

  /** Takes `name`, or says it is taken. */
  async claim(name: string, forkOf: string | null): Promise<boolean> {
    const sql = this.#table()
    if (
      sql.exec('SELECT 1 FROM databases WHERE name = ?', name).toArray().length
    )
      return false
    sql.exec(
      'INSERT INTO databases VALUES (?, ?, ?)',
      name,
      new Date().toISOString(),
      forkOf,
    )
    return true
  }

  async release(name: string): Promise<void> {
    this.#table().exec('DELETE FROM databases WHERE name = ?', name)
  }
}
