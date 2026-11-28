// SPDX-License-Identifier: Apache-2.0
/** Start a loopback Redis server before launching the app and flush its append-only log on exit. */
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const { mkdirSync, chownSync } = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { runApplication, withTermination } = require('./application.cjs')
const { serviceUser } = require('./service-user.cjs')

async function serve(signal) {
  const [command, ...args] = process.argv.slice(2)
  if (!command) throw new Error('Missing application command')
  const as = serviceUser(__dirname)
  const root = join(__dirname, 'redis')
  const data = join(__dirname, 'redisdata')
  mkdirSync(data, { recursive: true, mode: 0o700 })
  if (as.uid !== undefined) chownSync(data, as.uid, as.gid)
  const triple = process.arch === 'x64' ? 'x86_64-linux-gnu' : 'aarch64-linux-gnu'
  const env = {
    PATH: process.env.PATH,
    HOME: data,
    LD_LIBRARY_PATH: [join(root, 'usr/lib', triple), join(root, 'lib', triple), join(root, 'usr/lib')].join(':'),
  }
  const service = spawn(
    join(root, 'usr/bin/redis-server'),
    [
      '--bind',
      '127.0.0.1',
      '--port',
      '6379',
      '--protected-mode',
      'yes',
      '--dir',
      data,
      '--appendonly',
      'yes',
      '--daemonize',
      'no',
    ],
    { ...as, env, stdio: 'inherit' },
  )
  const closed = once(service, 'exit')
  void closed.catch(() => {})
  try {
    const deadline = Date.now() + 30_000
    for (;;) {
      if (signal.aborted) return
      if (service.exitCode !== null || service.signalCode || Date.now() >= deadline)
        throw new Error('Redis did not become ready')
      const status = spawnSync(
        join(root, 'usr/bin/redis-cli'),
        ['--raw', '-h', '127.0.0.1', '-p', '6379', 'INFO', 'server'],
        { ...as, env, encoding: 'utf8', timeout: 1000 },
      )
      // Another local service can already be answering on this port while our child is starting.
      const owner = /^process_id:(\d+)\r?$/m.exec(status.stdout ?? '')
      if (status.status === 0 && Number(owner?.[1]) === service.pid) break
      await Promise.race([delay(100), closed])
    }
    const serviceFailure = closed.then(() => {
      throw new Error('Redis stopped before its application')
    })
    process.exitCode = await runApplication(command, args, signal, serviceFailure)
  } finally {
    service.kill('SIGTERM')
    await closed
  }
}
withTermination(serve).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
