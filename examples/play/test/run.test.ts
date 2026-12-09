// SPDX-License-Identifier: Apache-2.0
/** The Run button's backend: code checks, exec's events, the run allowance and cleanup. */

import { describe, expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  DEFAULT_IMAGE,
  type Fetch,
  HermitboxApi,
  OUTPUT_LIMIT,
  readExec,
} from '../src/hermitbox.ts'
import { admit, DEFAULT_LIMITS, emptyLedger, record } from '../src/limits.ts'
import { MAX_CODE_CHARS, readCode, runOnce } from '../src/run.ts'
import type { Env } from '../src/runtime.ts'

describe('code', () => {
  test('empty, non-text and too-long code is refused', () => {
    expect(readCode('echo hi')).toBe('echo hi')
    expect(readCode('   ')).toBeUndefined()
    expect(readCode(42)).toBeUndefined()
    expect(readCode('x'.repeat(MAX_CODE_CHARS + 1))).toBeUndefined()
  })
})

describe('exec events', () => {
  test('output, exit and truncation are collected', () => {
    const text = [
      { type: 'stdout', data: 'hi\n', truncated: false },
      { type: 'stderr', data: 'warn\n', truncated: true },
      { type: 'exit', code: 0, timedOut: false, killed: false, durationMs: 3 },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n')
    expect(readExec(text)).toEqual({
      stdout: 'hi\n',
      stderr: 'warn\n',
      code: 0,
      timedOut: false,
      truncated: true,
    })
  })

  test('output past the limit is dropped as it streams, and the exit still read', async () => {
    const chunk = 'y\n'.repeat(32 * 1024)
    const events = Math.ceil((3 * OUTPUT_LIMIT) / chunk.length)
    const encoder = new TextEncoder()
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < events) {
          sent++
          const event = { type: 'stdout', data: chunk, truncated: false }
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
          return
        }
        const exit = { type: 'exit', code: null, timedOut: true, killed: true }
        controller.enqueue(
          encoder.encode(JSON.stringify({ ...exit, durationMs: 1 })),
        )
        controller.close()
      },
    })
    const api = new HermitboxApi({
      url: 'https://api',
      key: 'k',
      fetch: async () => new Response(body),
    })
    const ran = await api.exec('sbx', ['yes'], 20)
    expect(ran.value.stdout.length).toBe(OUTPUT_LIMIT)
    expect(ran.value).toMatchObject({
      code: null,
      timedOut: true,
      truncated: true,
    })
    expect(sent).toBe(events)
  })

  test('an error event is thrown', () => {
    const text = JSON.stringify({
      type: 'error',
      error: { code: 'exec_interrupted', message: 'gone' },
    })
    expect(() => readExec(text)).toThrow('gone')
  })
})

describe('run allowance', () => {
  test('runs and sessions count apart for one address', () => {
    const limits = { ...DEFAULT_LIMITS, startsPerWindow: 1, runsPerWindow: 1 }
    const ledger = record(
      emptyLedger(),
      limits,
      { box: 'a', session: 's', expiresAt: 100 },
      { address: 'x', fresh: true },
      0,
    )
    const session = { session: 't', address: 'x', fresh: true }
    expect(admit(ledger, limits, session, 1)).toBe('rate_limited')
    const run = { ...session, kind: 'run' as const }
    expect(admit(ledger, limits, run, 1)).toBeUndefined()
    const ran = record(
      ledger,
      limits,
      { box: 'b', session: 'r', expiresAt: 100 },
      run,
      1,
    )
    expect(admit(ran, limits, run, 2)).toBe('rate_limited')
  })
})

describe('runOnce', () => {
  function world(execStatus = 200) {
    const calls: string[] = []
    const bodies = new Map<string, unknown>()
    const capacity = {
      fetch: async (request: Request) => {
        calls.push(`capacity ${new URL(request.url).pathname}`)
        return Response.json({ admitted: true })
      },
    }
    const env = {
      CAPACITY: { idFromName: () => ({}), get: () => capacity },
    } as unknown as Env
    const send: Fetch = async (url, init) => {
      const path = new URL(url).pathname
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      if (typeof init?.body === 'string')
        bodies.set(path, JSON.parse(init.body))
      if (path === '/v1/sandboxes')
        return Response.json({ id: 'sbx', state: 'running' })
      if (path.endsWith('/exec'))
        return execStatus === 200
          ? new Response(
              `${JSON.stringify({ type: 'stdout', data: 'ok', truncated: false })}\n${JSON.stringify({ type: 'exit', code: 0, timedOut: false, killed: false, durationMs: 1 })}\n`,
            )
          : Response.json(
              { error: { code: 'refused', message: 'no' } },
              { status: execStatus },
            )
      return Response.json({ existed: true })
    }
    const api = new HermitboxApi({ url: 'https://api', key: 'k', fetch: send })
    return { calls, env, api, bodies }
  }

  test('a run asks for an admitted image, the command and the keep-alive', async () => {
    const { env, api, bodies } = world()
    await runOnce(env, 'echo ok', '1.2.3.4', api)
    const made = bodies.get('/v1/sandboxes') as Record<string, unknown>
    expect(made.image).toBe(DEFAULT_IMAGE)
    const keepAlive = SDK_DEFAULTS.entrypoint[2]
    const run = made.entrypoint as string[]
    expect(run.slice(0, 2)).toEqual([...SDK_DEFAULTS.entrypoint.slice(0, 2)])
    expect(run[2]?.endsWith(keepAlive)).toBe(true)
    expect(run[2]).toContain('/tmp/.hermitbox.sh')
    expect(made.env).toEqual({ ENV: '/tmp/.hermitbox.sh' })
    expect(made.network).toBe('none')
  })

  test('a run makes, runs, deletes and releases', async () => {
    const { calls, env, api } = world()
    const result = await runOnce(env, 'echo ok', '1.2.3.4', api)
    expect(result.stdout).toBe('ok')
    expect(calls).toEqual([
      'capacity /admit',
      'POST /v1/sandboxes',
      'POST /v1/sandboxes/sbx/exec',
      'DELETE /v1/sandboxes/sbx',
      'capacity /release',
    ])
  })

  test('a failed run still deletes its sandbox and releases its lease', async () => {
    const { calls, env, api } = world(422)
    await expect(runOnce(env, 'echo ok', '1.2.3.4', api)).rejects.toThrow('no')
    expect(calls.slice(-2)).toEqual([
      'DELETE /v1/sandboxes/sbx',
      'capacity /release',
    ])
  })
})
