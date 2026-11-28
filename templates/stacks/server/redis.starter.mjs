// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)

async function redis(...args) {
  try {
    const uri = new URL(process.env.REDIS_URL)
    const user = decodeURIComponent(uri.username)
    const password = decodeURIComponent(uri.password)
    uri.username = ''
    uri.password = ''
    const options = ['--raw', '-u', uri.href]
    if (user) options.push('--user', user)
    const { stdout } = await execute('.hermitbox/services/redis-cli', [...options, ...args], {
      env: password ? { ...process.env, REDISCLI_AUTH: password } : process.env,
    })
    return stdout.trimEnd()
  } catch {
    throw new Error('Redis operation failed')
  }
}

export async function initialize() {
  await redis('SET', 'message', 'Ready to edit', 'NX')
}

export async function read() {
  return redis('GET', 'message')
}
