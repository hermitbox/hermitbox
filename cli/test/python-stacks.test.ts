// SPDX-License-Identifier: AGPL-3.0-only
/** Python framework presets ship a pinned interpreter, reproducible packages and a runnable HTTP project. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['flask', 'fastapi', 'django', 'python']) {
  test(`${name} has an editable Python project, executable tests and preview`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing Python starter source')
    expect(plan.from).toMatch(/python:.+@sha256:[0-9a-f]{64}$/)
    expect(plan.files['AGENTS.md']).toContain('unittest')
    expect(plan.files['test_app.py']).toBeString()
    expect(plan.preview?.port).toBe(8000)
    expect(plan.start).toBeString()
    if (name === 'python') {
      expect(plan.files['public/index.html']).toBeString()
      expect(plan.start).toContain('--directory public')
    } else {
      expect(plan.files['requirements.txt']).toContain('--hash=sha256:')
      expect(plan.run?.join('\n')).toContain('--require-hashes')
    }
  })
}

test('the Python starter checks the app itself when an HTTP proxy answers successfully', async () => {
  const template = builtinTemplate('python')
  if (!template?.preview) throw new Error('Missing Python preview')
  let requests = 0
  let forwarded = 0
  const app = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      requests++
      return new Response('ready')
    },
  })
  const proxy = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      forwarded++
      return new Response('proxy')
    },
  })
  try {
    const check = template.preview.check.map((arg) =>
      arg.replace(
        `127.0.0.1:${template.preview!.port}`,
        `127.0.0.1:${app.port}`,
      ),
    )
    const url = proxy.url.href
    const process = Bun.spawn(check, {
      env: {
        ...Bun.env,
        HTTP_PROXY: url,
        http_proxy: url,
        NO_PROXY: '',
        no_proxy: '',
      },
      stdout: 'ignore',
      stderr: 'pipe',
      signal: AbortSignal.timeout(5000),
    })
    expect(
      await process.exited,
      await new Response(process.stderr).text(),
    ).toBe(0)
    expect(requests).toBe(1)
    expect(forwarded).toBe(0)
  } finally {
    app.stop(true)
    proxy.stop(true)
  }
})
