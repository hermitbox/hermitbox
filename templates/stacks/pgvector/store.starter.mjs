// SPDX-License-Identifier: Apache-2.0
import { sql } from './pg-client.mjs'

export async function initialize() {
  await sql(['-c', `CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE IF NOT EXISTS hermitbox_vector_samples (name text PRIMARY KEY, location vector(3) NOT NULL);
    INSERT INTO hermitbox_vector_samples VALUES
      ('Sun terrace','[1,0,0]'),('Rain garden','[0,1,0]'),('Warm nursery','[0,0,1]')
      ON CONFLICT DO NOTHING;`])
}
export async function read() {
  return sql(['-f', 'query.sql'], {PGOPTIONS:'-c default_transaction_read_only=on'})
}
