// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'

export function chatServer(respond) {
  let busy = false
  return createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    response.setHeader('Cache-Control', 'no-store')
    try {
      if (request.method === 'GET' && path === '/') {
        const page = await readFile('public/index.html')
        response.writeHead(200, {'content-type':'text/html; charset=utf-8'}).end(page)
        return
      }
      if (request.method !== 'POST' || path !== '/chat') { response.writeHead(404).end(); return }
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') { response.writeHead(415).end(); return }
      let bytes = 0
      const chunks = []
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > 8192) { response.writeHead(413).end(); return }
        chunks.push(chunk)
      }
      let message
      try { message = JSON.parse(Buffer.concat(chunks).toString()).message } catch {}
      if (typeof message !== 'string' || !message.trim() || message.length > 1500) { response.writeHead(400).end(); return }
      if (busy) { response.writeHead(429).end(); return }
      busy = true
      try {
        const signal = AbortSignal.timeout(90000)
        const instructions = await readFile('instructions.txt','utf8')
        const answer = await respond(instructions, message, signal)
        if (typeof answer !== 'string' || !answer.trim()) throw Error('Empty answer')
        response.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({answer}))
      } finally { busy = false }
    } catch { response.writeHead(502).end('The local assistant could not answer.') }
  })
}
