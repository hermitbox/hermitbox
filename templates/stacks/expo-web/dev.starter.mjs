// SPDX-License-Identifier: Apache-2.0
/** Forward the web preview to Expo's own loopback Metro server and keep its entry under the mount. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { constants } from 'node:http2'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { createProxyServer } from 'httpxy'

const mount = process.env.HERMITBOX_PREVIEW_PATH || ''
const proxy = createProxyServer({})
let target
const front = createServer(async (request, response) => {
  try {
    if (!target) throw new Error('Metro is starting')
    if (request.url?.split('?')[0] !== '/') {
      await proxy.web(request, response, { target })
      return
    }
    const page = await fetch(target, { headers: { accept: 'text/html' } })
    const html = await page.text()
    response.writeHead(page.status, { 'content-type': page.headers.get('content-type') || 'text/html' })
    // Expo's single-page dev template emits an origin-relative Metro entry.
    response.end(html.replace(/(<script\b[^>]*\bsrc=")\/(?!\/)/g, `$1${mount}/`))
  } catch {
    if (!response.headersSent) response.writeHead(constants.HTTP_STATUS_SERVICE_UNAVAILABLE)
    response.end()
  }
})
front.on('upgrade', (request, socket, head) => {
  if (!target) return socket.destroy()
  proxy.ws(request, socket, { target }, head).catch(() => socket.destroy())
})
front.listen(Number(process.env.PORT || 8081), '127.0.0.1')
await once(front, 'listening')

const require = createRequire(import.meta.url)
const child = spawn(process.execPath, [
  require.resolve('expo/bin/cli'), 'start', '--web', '--localhost', '--port', '0', '--max-workers', '2',
], {
  stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...process.env, EXPO_OFFLINE: '1', BROWSER: 'none' },
})
const lines = createInterface({ input: child.stdout })
lines.on('line', (line) => {
  console.log(line)
  const listening = line.match(/^Waiting on http:\/\/localhost:(\d+)\/?$/)
  if (listening) target = `http://127.0.0.1:${listening[1]}`
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal))
const [code] = await once(child, 'exit')
front.closeAllConnections()
front.close()
process.exitCode = code ?? 1
