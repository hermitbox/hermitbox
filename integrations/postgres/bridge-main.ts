// SPDX-License-Identifier: Apache-2.0
/**
 * The bridge as a program that always starts, for `bridge.bundle.txt`: Node has no
 * `import.meta.main`, so `bridge.ts`'s own entry only runs under Bun. Takes the database's
 * WebSocket address and a port; the token comes from HERMITBOX_PG_TOKEN and the password every
 * client must give from HERMITBOX_PG_PASSWORD, never an argument.
 * It removes `<its own file>.ready` as it starts and writes it, with its pid, once it holds the
 * port, so whoever started it can tell this run's listener from another program's on that port.
 */
import { rmSync, writeFileSync } from 'node:fs'
import { listen } from './bridge.ts'

const DEFAULT_PORT = 5432
const [url, port] = process.argv.slice(2)
const token = process.env.HERMITBOX_PG_TOKEN
const password = process.env.HERMITBOX_PG_PASSWORD
if (
  !token ||
  !password ||
  !(url?.startsWith('wss://') || url?.startsWith('ws://'))
) {
  console.error(
    "usage: HERMITBOX_PG_TOKEN='…' HERMITBOX_PG_PASSWORD='…' hermitbox-pg-bridge.mjs 'wss://…/wire' [port]",
  )
  process.exit(2)
}
// A marker left by an earlier run, before a restart, never stands for this one: it goes first,
// and comes back only once this run holds the port.
const self = process.argv[1]
if (self) rmSync(`${self}.ready`, { force: true })
const served = await listen(
  url,
  token,
  port ? Number(port) : DEFAULT_PORT,
  password,
)
if (self) writeFileSync(`${self}.ready`, `${process.pid}\n`)
console.log(`bridge: listening on 127.0.0.1:${served.port}`)
