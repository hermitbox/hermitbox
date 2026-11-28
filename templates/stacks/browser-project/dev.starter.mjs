// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { scenario, startBrowser } from './scenario.mjs'

if (process.getuid() === 0) throw Error('The browser project requires its ordinary sandbox user')
const program = resolve('.hermitbox-browser', (await readFile('.hermitbox-browser/executable', 'utf8')).trim())
const triple = process.arch === 'x64' ? 'x86_64-linux-gnu' : 'aarch64-linux-gnu'
const system = resolve('.hermitbox-browser/system')
const browser = await startBrowser(program, {
  ...process.env,
  LD_LIBRARY_PATH: [system + '/usr/lib/' + triple, system + '/lib/' + triple].join(':'),
  FONTCONFIG_FILE: resolve('fonts.conf'),
})
const port = Number(process.env.PORT ?? 8000)
let active = false
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const path = new URL(req.url, 'http://localhost').pathname
  try {
    if (req.method === 'GET' && (path === '/' || path === '/page')) {
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(await readFile(path === '/' ? 'index.html' : 'page.html'))
    } else if (req.method === 'POST' && path === '/run') {
      if (active) {
        res.writeHead(429).end()
        return
      }
      active = true
      try {
        const result = await scenario(browser, 'http://127.0.0.1:' + port + '/page')
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
      } finally {
        active = false
      }
    } else {
      res.writeHead(404).end()
    }
  } catch {
    res.writeHead(502).end('The browser project could not finish this request.')
  }
})
process.once('SIGTERM', close)
process.once('SIGINT', close)
async function close() {
  server.closeAllConnections()
  server.close()
  await browser.close()
}
server.listen(port, '127.0.0.1')
await once(server, 'listening')
