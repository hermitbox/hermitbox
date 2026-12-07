// SPDX-License-Identifier: Apache-2.0
/**
 * The bridge as a program that always starts, for `bridge.bundle.txt`: Node has no
 * `import.meta.main`, so `bridge.ts`'s own entry only runs under Bun. Takes the database's
 * WebSocket address and a port; the token comes from HERMITBOX_PG_TOKEN, never an argument.
 * Once it holds the port it writes `<its own file>.ready`, so whoever started it can tell its
 * listener from another program's on the same port.
 */
import { writeFileSync } from 'node:fs'
import { listen } from './bridge.ts'

const DEFAULT_PORT = 5432
const [url, port] = process.argv.slice(2)
const token = process.env.HERMITBOX_PG_TOKEN
if (!token || !(url?.startsWith('wss://') || url?.startsWith('ws://'))) {
  console.error(
    "usage: HERMITBOX_PG_TOKEN='…' hermitbox-pg-bridge.mjs 'wss://…/wire' [port]",
  )
  process.exit(2)
}
const served = await listen(url, token, port ? Number(port) : DEFAULT_PORT)
const self = process.argv[1]
if (self) writeFileSync(`${self}.ready`, `${process.pid}\n`)
console.log(`bridge: postgres://postgres@127.0.0.1:${served.port}/postgres`)
