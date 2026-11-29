// SPDX-License-Identifier: AGPL-3.0-only
/** Drive the browser login and kernel channels through a JupyterLab preview. */
import { expect } from 'bun:test'
import { on, once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { MINUTE_MS } from '../src/durations.ts'

export async function notebookSession(
  edge: string,
  url: URL,
  mount: string,
  token: string,
) {
  const cookies = new Map<string, string>()
  function sessionHeaders() {
    const headers = new Headers({ host: url.host, origin: url.origin })
    if (cookies.size)
      headers.set(
        'cookie',
        [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
      )
    const xsrf = cookies.get('_xsrf')
    if (xsrf) headers.set('x-xsrftoken', xsrf)
    return headers
  }
  async function send(path: string, init?: RequestInit, prefix = mount) {
    const headers = sessionHeaders()
    if (typeof init?.body === 'string')
      headers.set('content-type', 'application/json')
    const response = await fetch(new URL(prefix + path, edge), {
      ...init,
      headers,
      redirect: 'manual',
    })
    for (const item of response.headers.getSetCookie()) {
      const pair = item.split(';', 1)[0]
      const index = pair.indexOf('=')
      cookies.set(pair.slice(0, index), pair.slice(index + 1))
    }
    return response
  }

  const anonymous = await send(
    '/api/contents/analysis.ipynb',
    undefined,
    url.pathname.replace(/\/$/, ''),
  )
  expect(anonymous.status).toBe(StatusCodes.FORBIDDEN)
  await anonymous.body?.cancel()
  const login = await send('/login')
  expect(login.status).toBe(StatusCodes.OK)
  await login.body?.cancel()
  const xsrf = cookies.get('_xsrf')
  if (!xsrf) throw new Error('Missing Jupyter login form cookie')
  const session = await send('/login', {
    method: 'POST',
    body: new URLSearchParams({ _xsrf: xsrf, password: token }),
  })
  expect(session.status).toBe(StatusCodes.MOVED_TEMPORARILY)
  await session.body?.cancel()
  const file = await send('/api/contents/analysis.ipynb')
  expect(file.status).toBe(StatusCodes.OK)
  expect((await file.json()).content.nbformat).toBe(4)
  const outside = await send('/api/contents/.hermitbox/jupyter/access-token')
  expect(outside.status).toBe(StatusCodes.NOT_FOUND)
  await outside.body?.cancel()

  const kernel = await send('/api/kernels', {
    method: 'POST',
    body: JSON.stringify({ name: 'python3' }),
  })
  expect(kernel.status).toBe(StatusCodes.CREATED)
  const kernelPath = `/api/kernels/${(await kernel.json()).id}`
  const sessionId = crypto.randomUUID()
  const messageId = crypto.randomUUID()
  const endpoint = new URL(`${mount}${kernelPath}/channels`, edge)
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
  endpoint.searchParams.set('session_id', sessionId)
  const socket = new WebSocket(endpoint.href, {
    headers: Object.fromEntries(sessionHeaders()),
  })
  try {
    const signal = AbortSignal.timeout(MINUTE_MS)
    await once(socket, 'open', { signal })
    const events = on(socket, 'message', { signal })
    try {
      socket.send(
        JSON.stringify({
          channel: 'shell',
          header: {
            session: sessionId,
            msg_id: messageId,
            username: 'hermitbox',
            date: new Date().toISOString(),
            msg_type: 'execute_request',
            version: '5.3',
          },
          parent_header: {},
          metadata: {},
          content: {
            code: '6 * 7',
            silent: false,
            store_history: false,
            user_expressions: {},
            allow_stdin: false,
            stop_on_error: true,
          },
        }),
      )
      for await (const [data] of events) {
        const frame = JSON.parse(String(data))
        if (frame.parent_header?.msg_id !== messageId) continue
        if (frame.header.msg_type === 'error')
          throw new Error('Notebook execution failed')
        if (frame.header.msg_type === 'execute_result') {
          expect(frame.content.data['text/plain']).toBe('42')
          break
        }
      }
    } finally {
      await events.return?.()
    }
  } finally {
    socket.terminate()
    const removed = await send(kernelPath, { method: 'DELETE' })
    expect(removed.status).toBe(StatusCodes.NO_CONTENT)
  }
}
