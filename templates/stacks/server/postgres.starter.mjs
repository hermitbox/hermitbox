// SPDX-License-Identifier: Apache-2.0
import { sql } from './pg-client.mjs'

export async function initialize() {
  await sql(['-c', "CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO messages VALUES (1, 'Ready to edit') ON CONFLICT (id) DO NOTHING"])
}

export async function read() {
  return sql(['-c', 'SELECT body FROM messages WHERE id=1'])
}
