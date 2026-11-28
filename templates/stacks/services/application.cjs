// SPDX-License-Identifier: Apache-2.0
/** Give the app its own session and drain its process group before releasing its fork-local service. */
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { readdirSync, readFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')

function stat(pid) {
  try {
    const line = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The executable's parenthesized name can itself contain spaces and closing parentheses.
    const fields = line.slice(line.lastIndexOf(')') + 2).split(' ')
    // proc_pid_stat(5) fields 3, 5, 6 and 22 follow the command name.
    return { state: fields[0], group: Number(fields[2]), session: Number(fields[3]), started: fields[19] }
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
    return false
  }
}

function groupRunning(pid, started) {
  if (!signalGroup(pid, 0)) return false
  if (process.platform !== 'linux') return true
  const leader = stat(pid)
  if (leader && leader.started !== started) return false
  // Shells can exit before their foreground child finishes its TERM handler. A zombie, on
  // the other hand, has finished and may wait for the container's PID 1 to reap it.
  return readdirSync('/proc').some((name) => {
    if (!/^\d+$/.test(name)) return false
    const member = stat(name)
    return member?.group === pid && member.session === pid && !['Z', 'X'].includes(member.state)
  })
}

async function drain(child, started) {
  if (!child.pid || !groupRunning(child.pid, started)) return
  for (const [signal, grace] of [['SIGTERM', 5000], ['SIGKILL', 1000]]) {
    if (!signalGroup(child.pid, signal)) return
    const until = performance.now() + grace
    do {
      await delay(50)
      if (!groupRunning(child.pid, started)) return
    } while (performance.now() < until)
  }
  child.unref()
  throw new Error('Application processes did not stop')
}

async function withTermination(run) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  try {
    await run(controller.signal)
  } finally {
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
  }
}

async function runApplication(command, args, signal, serviceFailure) {
  if (signal.aborted) return 0
  // detached makes the child the leader of a new Unix process group and session.
  const child = spawn(command, args, { stdio: 'inherit', detached: true })
  const exited = once(child, 'exit')
  const started = child.pid && process.platform === 'linux' ? stat(child.pid)?.started : undefined
  const interrupted = Promise.withResolvers()
  signal.addEventListener('abort', interrupted.resolve, { once: true })
  try {
    const events = [exited, interrupted.promise]
    if (serviceFailure) events.push(serviceFailure)
    await Promise.race(events)
  } finally {
    signal.removeEventListener('abort', interrupted.resolve)
    await drain(child, started)
  }
  const [status] = await exited
  return status ?? (signal.aborted ? 0 : 1)
}

module.exports = { runApplication, withTermination }
