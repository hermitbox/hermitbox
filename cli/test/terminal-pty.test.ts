// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox terminal` driven through a real pseudo-terminal whose size is unknown
 * (0 by 0), as `script` with piped input gives it, against a fake agent that, like the real
 * one, ends the session on a size of 0. The typed line comes back and `exit` ends it. */
import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** An API and an agent in one server: the sandbox, its token, and its terminal socket. */
function fakeHost() {
  const asked: string[] = []
  const sizes: [number, number][] = []
  const encode = (text: string) => Buffer.from(text).toString('base64')
  const out = (text: string) =>
    JSON.stringify({ type: 'output', stream: 'stdout', bytes: encode(text) })
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      asked.push(`${request.method} ${url.pathname}`)
      if (url.pathname === '/_hermitbox/terminal') {
        if (
          server.upgrade(request, {
            headers: { 'sec-websocket-protocol': 'hermitbox' },
          })
        )
          return
        return new Response('no upgrade', { status: 400 })
      }
      if (url.pathname.endsWith('/token'))
        return Response.json({
          url: `http://127.0.0.1:${server.port}`,
          token: 'test-token',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        })
      if (url.pathname === '/v1/sandboxes/sb_1')
        return Response.json({ id: 'sb_1', state: 'running' })
      return Response.json(
        { error: { code: 'not_found', message: url.pathname } },
        { status: 404 },
      )
    },
    websocket: {
      open(socket) {
        socket.send(out('$ '))
      },
      message(socket, raw) {
        const input = JSON.parse(String(raw)) as {
          type: string
          bytes?: string
          cols?: number
          rows?: number
        }
        if (input.type === 'resize') {
          sizes.push([input.cols ?? -1, input.rows ?? -1])
          // As agent/src/pty.rs: a size of 0 is refused, which ends the session.
          if (!input.cols || !input.rows) socket.close()
          return
        }
        if (input.type !== 'stdin') return
        const text = Buffer.from(input.bytes ?? '', 'base64').toString()
        socket.send(out(text.replace(/\r/g, '\r\n')))
        if (text.includes('echo door-$((6*7))'))
          socket.send(out('door-42\r\n$ '))
        if (text.includes('exit')) {
          socket.send(JSON.stringify({ type: 'exit', result: { code: 0 } }))
          socket.close()
        }
      },
    },
  })
  return { server, asked, sizes }
}

/** The CLI's environment: its own home, and the fake host as its API. */
function env(port: number | undefined) {
  const home = mkdtempSync(join(tmpdir(), 'hbx-pty-'))
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CONFIG_HOME: home,
    HERMITBOX_API_URL: `http://127.0.0.1:${port}`,
    HERMITBOX_API_KEY: 'test-key',
  }
}

const cli = `${process.execPath} cli/src/main.ts sandbox terminal sb_1`
const typed = ['echo door-$((6*7))\r', 'exit\r']

test('under script(1) with piped input, the typed line comes back and exit ends it', async () => {
  const { server, sizes } = fakeHost()
  try {
    const run = Bun.spawn(
      ['script', '-qefc', `${cli}; echo client-exit=$?`, '/dev/null'],
      { env: env(server.port), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    )
    // Typed only after the session would already have ended without the fix.
    await Bun.sleep(1500)
    for (const line of typed) {
      run.stdin.write(line)
      run.stdin.flush()
      await Bun.sleep(500)
    }
    run.stdin.end()
    const text = await new Response(run.stdout).text()
    await run.exited
    expect(text).toContain('door-42')
    expect(text).toContain('client-exit=0')
    expect(sizes.every(([cols, rows]) => cols > 0 && rows > 0)).toBe(true)
  } finally {
    server.stop(true)
  }
})

test('in a python pty with timed writes, the typed line comes back and exit ends it', async () => {
  const { server, sizes } = fakeHost()
  const dir = mkdtempSync(join(tmpdir(), 'hbx-pty-py-'))
  const script = join(dir, 'drive.py')
  writeFileSync(
    script,
    `import os, pty, sys, time, select
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
start = time.time(); out = b''
writes = [(1.5, b'echo door-$((6*7))\\r'), (2.0, b'exit\\r')]
while time.time() - start < 20:
    r, _, _ = select.select([fd], [], [], 0.1)
    if r:
        try: data = os.read(fd, 4096)
        except OSError: break
        if not data: break
        out += data
    while writes and time.time() - start >= writes[0][0]:
        os.write(fd, writes.pop(0)[1])
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode(errors='replace'))
sys.stdout.write('\\nclient-exit=%d\\n' % os.waitstatus_to_exitcode(status))
`,
  )
  try {
    const run = Bun.spawn(['python3', script, ...cli.split(' ')], {
      env: env(server.port),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const text = await new Response(run.stdout).text()
    await run.exited
    expect(text).toContain('door-42')
    expect(text).toContain('client-exit=0')
    expect(sizes.every(([cols, rows]) => cols > 0 && rows > 0)).toBe(true)
  } finally {
    server.stop(true)
  }
})
