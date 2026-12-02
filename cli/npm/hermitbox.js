#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The `hermitbox` command of the npm package `@hermitbox/cli`: it runs the
 * CLI's binary for this machine, from the platform package npm installed
 * beside it, and passes on its arguments, standard streams, signals and exit.
 * It is not for building, downloading or updating the binary.
 */
import { spawn } from 'node:child_process'
import { accessSync, chmodSync, constants } from 'node:fs'
import { createRequire } from 'node:module'

const platforms = { linux: { x64: 'linux-x64', arm64: 'linux-arm64' } }
const platform = platforms[process.platform]?.[process.arch]
if (!platform) {
  console.error(
    `hermitbox: the CLI has no binary for ${process.platform} ${process.arch}; it runs on Linux, x64 and arm64.`,
  )
  process.exit(1)
}
const pkg = `@hermitbox/cli-${platform}`
let binary
try {
  binary = createRequire(import.meta.url).resolve(`${pkg}/hermitbox`)
} catch {
  console.error(
    `hermitbox: ${pkg} isn't installed. Install @hermitbox/cli again without leaving out optional dependencies.`,
  )
  process.exit(1)
}
try {
  accessSync(binary, constants.X_OK)
} catch {
  chmodSync(binary, 0o755)
}
const child = spawn(binary, process.argv.slice(2), { stdio: 'inherit' })
const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP']
for (const signal of forwarded) process.on(signal, () => child.kill(signal))
child.on('error', (error) => {
  console.error(`hermitbox: ${error.message}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal) {
    for (const name of forwarded) process.removeAllListeners(name)
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
