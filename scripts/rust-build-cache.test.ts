// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Rust build cache's R2 WebDAV setup (.github/actions/rust-build-cache/session.sh):
 * trusted main runs exchange GitHub OIDC for a short-lived write session and mask it;
 * pull requests, forks, and topic branches stay READ_ONLY without touching OIDC; and an
 * unreachable cache degrades to READ_ONLY rather than failing the build.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function httpStatus(reason: string): number {
  const entry = Object.entries(STATUS_CODES).find(([, text]) => text === reason)
  if (!entry) throw new Error(`Unknown HTTP status: ${reason}`)
  return Number(entry[0])
}
const HTTP_UNAUTHORIZED = httpStatus('Unauthorized')
const HTTP_NOT_FOUND = httpStatus('Not Found')
const HTTP_SERVICE_UNAVAILABLE = httpStatus('Service Unavailable')

const script = join(
  import.meta.dir,
  '..',
  '.github',
  'actions',
  'rust-build-cache',
  'session.sh',
)

interface RunResult {
  env: Record<string, string>
  stdout: string
  summary: string
  oidcCalls: number
  tokenCalls: number
}

function parseEnv(text: string): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (!line) continue
    const idx = line.indexOf('=')
    if (idx > 0) entries[line.slice(0, idx)] = line.slice(idx + 1)
  }
  return entries
}

async function runSession(
  extraEnv: Record<string, string>,
  options: { failToken?: boolean; includeOidc?: boolean } = {},
): Promise<RunResult> {
  let oidcCalls = 0
  let tokenCalls = 0
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/oidc') {
        oidcCalls += 1
        if (request.headers.get('Authorization') !== 'bearer req-secret') {
          return new Response(null, { status: HTTP_UNAUTHORIZED })
        }
        return Response.json({ value: 'oidc-jwt-fixture' })
      }
      if (url.pathname === '/token' && request.method === 'POST') {
        tokenCalls += 1
        if (options.failToken) {
          return new Response(null, { status: HTTP_SERVICE_UNAVAILABLE })
        }
        if (request.headers.get('Authorization') !== 'Bearer oidc-jwt-fixture') {
          return new Response(null, { status: HTTP_UNAUTHORIZED })
        }
        return Response.json({
          token: 'session-jwt-fixture',
          expiresAt: '2026-12-03T16:00:00.000Z',
        })
      }
      return new Response(null, { status: HTTP_NOT_FOUND })
    },
  })

  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-rust-build-cache-'))
  try {
    const envFile = join(dir, 'github_env')
    const summaryFile = join(dir, 'summary')
    writeFileSync(envFile, '')
    writeFileSync(summaryFile, '')
    const base = `http://127.0.0.1:${server.port}`
    const env: Record<string, string> = {
      ...process.env,
      GITHUB_ENV: envFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      HERMITBOX_CACHE_URL: base,
      HERMITBOX_SCCACHE_REPO: 'hermitbox',
      GITHUB_REPOSITORY: 'hermitbox/hermitbox',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'push',
      ...(options.includeOidc === false
        ? {
            ACTIONS_ID_TOKEN_REQUEST_URL: '',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
          }
        : {
            ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?version=1`,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-secret',
          }),
      ...extraEnv,
    }
    const proc = Bun.spawn(['bash', script], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    return {
      env: parseEnv(readFileSync(envFile, 'utf8')),
      stdout,
      summary: readFileSync(summaryFile, 'utf8'),
      oidcCalls,
      tokenCalls,
    }
  } finally {
    server.stop()
    rmSync(dir, { recursive: true })
  }
}

test('trusted main push, dispatch, and schedule mint a masked READ_WRITE session', async () => {
  for (const event of ['push', 'workflow_dispatch', 'schedule']) {
    const res = await runSession({ GITHUB_EVENT_NAME: event })
    expect(res.env.SCCACHE_WEBDAV_RW_MODE).toBe('READ_WRITE')
    expect(res.env.SCCACHE_WEBDAV_TOKEN).toBe('session-jwt-fixture')
    expect(res.env.HERMITBOX_CACHE_SESSION).toBe('session-jwt-fixture')
    expect(res.env.SCCACHE_WEBDAV_ENDPOINT).toEndWith('/sccache/hermitbox')
    expect(res.stdout).toContain('::add-mask::session-jwt-fixture')
    expect(res.oidcCalls).toBe(1)
    expect(res.tokenCalls).toBe(1)
  }
})

test('pull requests, forks, and topic branches stay READ_ONLY without requesting OIDC', async () => {
  const untrusted = [
    { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge' },
    { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/k12-topic' },
    { GITHUB_REPOSITORY: 'someone/hermitbox' },
    { GITHUB_EVENT_NAME: 'pull_request_target' },
  ]
  for (const overrides of untrusted) {
    const res = await runSession(overrides)
    expect(res.env.SCCACHE_WEBDAV_RW_MODE).toBe('READ_ONLY')
    expect(res.env.SCCACHE_WEBDAV_TOKEN).toBeUndefined()
    expect(res.oidcCalls).toBe(0)
    expect(res.tokenCalls).toBe(0)
  }
})

test('missing OIDC permissions or a failing token exchange fall back to READ_ONLY', async () => {
  const noOidc = await runSession({}, { includeOidc: false })
  expect(noOidc.env.SCCACHE_WEBDAV_RW_MODE).toBe('READ_ONLY')
  expect(noOidc.env.SCCACHE_WEBDAV_TOKEN).toBeUndefined()

  const failed = await runSession({}, { failToken: true })
  expect(failed.env.SCCACHE_WEBDAV_RW_MODE).toBe('READ_ONLY')
  expect(failed.env.SCCACHE_WEBDAV_TOKEN).toBeUndefined()
  expect(failed.stdout).toContain('::warning::')
})
