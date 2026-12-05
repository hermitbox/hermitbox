// SPDX-License-Identifier: Apache-2.0
/** The app builder's own records, one JSON file on the machine it runs on, written whole and
 * renamed into place. Hermitbox keeps the sandboxes and snapshots; this keeps which belong to
 * which project. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class Store<T> {
  #records: Record<string, T>
  constructor(readonly path: string) {
    try {
      this.#records = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      this.#records = {}
    }
  }
  get(id: string): T | undefined {
    return this.#records[id]
  }
  all(): T[] {
    return Object.values(this.#records)
  }
  put(id: string, record: T) {
    this.#records[id] = record
    this.#write()
  }
  delete(id: string) {
    delete this.#records[id]
    this.#write()
  }
  #write() {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(this.#records, null, 2), {
      mode: 0o600,
    })
    renameSync(temporary, this.path)
  }
}
