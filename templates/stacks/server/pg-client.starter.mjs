// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export async function sql(args, env = {}) {
  const uri = new URL(process.env.DATABASE_URL)
  const { stdout } = await execute('.hermitbox/services/postgres/bin/psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: {
      ...process.env, ...env,
      PGHOST: uri.hostname, PGPORT: uri.port, PGDATABASE: decodeURIComponent(uri.pathname.slice(1)),
      PGUSER: decodeURIComponent(uri.username), PGPASSWORD: decodeURIComponent(uri.password),
    },
  })
  return stdout.trimEnd()
}
