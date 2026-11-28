// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chatServer } from './http.mjs'
import { respond } from './respond.mjs'

// Listen on an ephemeral private port for the model, then expose only the SDK application.
import { createServer } from 'node:net'
const reservation = createServer()
reservation.listen(0, '127.0.0.1')
await once(reservation, 'listening')
const port = reservation.address().port
await new Promise((done) => reservation.close(done))
const modelURL = 'http://127.0.0.1:' + port
const model = spawn('/app/llama-server', [
  '-m', 'model.gguf', '--alias', 'smollm2', '--ctx-size', '2048', '--parallel', '1',
  '--threads', '2', '--gpu-layers', '0', '--host', '127.0.0.1', '--port', String(port),
  '--no-webui', '--log-disable',
], { stdio: 'inherit' })
const http = chatServer((...args) => respond(modelURL + '/v1', ...args))
let stopping = false
function stop() {
  stopping = true
  http.closeAllConnections()
  http.close()
  if (model.exitCode === null) model.kill('SIGTERM')
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
const exited = once(model, 'exit')
try {
  const ready = async () => {
    while (!stopping && model.exitCode === null && model.signalCode === null) {
      const health = await fetch(modelURL + '/health').catch(() => null)
      if (health?.ok && (await health.json()).status === 'ok') return true
      await health?.body?.cancel()
      await delay(125)
    }
    return false
  }
  if (await Promise.race([ready(),exited.then(() => false)])) {
    http.listen(Number(process.env.PORT ?? 8000), '127.0.0.1')
    await once(http, 'listening')
  }
  const [code] = await exited
  if (!stopping) process.exitCode = code || 1
} finally { stop() }
