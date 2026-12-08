// SPDX-License-Identifier: AGPL-3.0-only
/** Release downloads over a real loopback socket that is slow, stalls or is cut mid-body: an
 * attempt ends on a stall, not on the transfer's length, and the next resumes with a Range
 * request. Also the progress lines. Not for signature or archive checks (bundle.test.ts). */
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getReasonPhrase, StatusCodes } from 'http-status-codes'
import { bundleStatement } from '../../control/src/bundle-release.ts'
import { SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { bootstrapStatement } from '../../control/src/join-bootstrap.ts'
import {
  RELEASE_KEY_TYPE,
  signRelease,
} from '../../control/src/release-signature.ts'
import {
  compareReleaseVersion,
  expectedPythonVersion,
  isNightlyVersion,
  isReleaseVersion,
} from '../../control/src/release-version.ts'
import {
  RELEASE_FILES,
  serverManifest,
} from '../../control/src/server-release.ts'
import {
  DOWNLOAD_ATTEMPTS,
  type DownloadOptions,
  downloadReleaseAsset,
  newerRelease,
  selectedRelease,
} from '../src/bundle-download.ts'
import { verifyBootstrapOffer } from '../src/join-trust.ts'
import { quietProgress, streamProgress } from '../src/progress.ts'
import { shouldSwitchFromNightly } from '../src/up-local.ts'
import { upgrade } from '../src/upgrade.ts'

const BODY = 'the whole release asset, in a number of pieces'
/** A stall limit short enough for a test and long against loopback's latency. */
const STALL_MS = SECOND_MS / 4
const quick: DownloadOptions = {
  pause: 0,
  stall: STALL_MS,
  progress: quietProgress,
}

type Answer = (socket: Socket, request: string) => void

/** A loopback HTTP server that answers each request in turn with the next of `answers`. */
async function serve(answers: Answer[]) {
  const requests: string[] = []
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('data', (data) => {
      const answer = answers[Math.min(requests.length, answers.length - 1)]
      requests.push(data.toString())
      answer?.(socket, data.toString())
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    /** The Range header each request sent, or null. */
    ranges: () =>
      requests.map((request) => /^range: (.+)\r$/im.exec(request)?.[1] ?? null),
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

function head(status: number, headers: Record<string, string | number>) {
  return (
    `HTTP/1.1 ${status} ${getReasonPhrase(status)}\r\n` +
    Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('') +
    'connection: close\r\n\r\n'
  )
}

function answer(status: number, body = ''): Answer {
  return (socket) =>
    socket.end(
      head(status, { 'content-length': Buffer.byteLength(body) }) + body,
    )
}

/** The byte the request's Range starts at, or 0. */
function start(request: string) {
  return Number(/^range: bytes=(\d+)-\r$/im.exec(request)?.[1] ?? 0)
}

/** Answers the Range a request asks for with 206, or the whole body with 200, sending the bytes
 * from `from` up to `to` and then doing `then` to the socket. */
function body(
  then: 'end' | 'stall' | 'reset',
  to = BODY.length,
  pieceMs = 0,
): Answer {
  return async (socket, request) => {
    const from = start(request)
    socket.write(
      from
        ? head(StatusCodes.PARTIAL_CONTENT, {
            'content-length': BODY.length - from,
            'content-range': `bytes ${from}-${BODY.length - 1}/${BODY.length}`,
          })
        : head(StatusCodes.OK, { 'content-length': BODY.length, etag: '"a"' }),
    )
    for (let at = from; at < to; at += 4) {
      socket.write(BODY.slice(at, Math.min(at + 4, to)))
      if (pieceMs) await Bun.sleep(pieceMs)
    }
    if (then === 'end') socket.end()
    // A reset discards what the peer has not read yet; real cuts come after bytes were read.
    if (then === 'reset') setTimeout(() => socket.resetAndDestroy(), 50)
  }
}

function directory() {
  return mkdtempSync(join(tmpdir(), 'hermitbox-download-'))
}

async function within(
  answers: Answer[],
  run: (base: string, dir: string) => Promise<void>,
) {
  const server = await serve(answers)
  const dir = directory()
  try {
    await run(server.base, dir)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return server
}

test('a slow transfer that takes far longer than the stall limit still finishes in one request', async () => {
  // About a dozen pieces, each well inside the stall limit: the whole takes several limits.
  const server = await within(
    [body('end', BODY.length, STALL_MS / 2)],
    async (base, dir) => {
      const target = join(dir, 'asset')
      await downloadReleaseAsset(base, 'asset', target, 1024, quick)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
    },
  )
  expect(server.requests.length).toBe(1)
})

test('a transfer that stalls mid-body resumes from where it stopped', async () => {
  const server = await within(
    [body('stall', 12), body('end')],
    async (base, dir) => {
      const target = join(dir, 'asset')
      await downloadReleaseAsset(base, 'asset', target, 1024, quick)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
    },
  )
  expect(server.ranges()).toEqual([null, 'bytes=12-'])
  // The second request is sent only if the first answer's ETag still holds.
  expect(server.requests[1]).toMatch(/^if-range: "a"\r$/im)
})

test('a connection cut mid-body resumes, and so does each cut after it', async () => {
  const server = await within(
    [body('reset', 8), body('reset', 20), body('end')],
    async (base, dir) => {
      const target = join(dir, 'asset')
      await downloadReleaseAsset(base, 'asset', target, 1024, quick)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
    },
  )
  expect(server.ranges()).toEqual([null, 'bytes=8-', 'bytes=20-'])
})

test('a server that ignores the range sends the whole file again, and it replaces the part', async () => {
  const server = await within(
    [body('reset', 8), answer(StatusCodes.OK, BODY)],
    async (base, dir) => {
      const target = join(dir, 'asset')
      await downloadReleaseAsset(base, 'asset', target, 1024, quick)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
    },
  )
  expect(server.ranges()).toEqual([null, 'bytes=8-'])
})

test('a refused range starts the file again from its first byte', async () => {
  const server = await within(
    [
      body('reset', 8),
      answer(StatusCodes.REQUESTED_RANGE_NOT_SATISFIABLE),
      body('end'),
    ],
    async (base, dir) => {
      const target = join(dir, 'asset')
      await downloadReleaseAsset(base, 'asset', target, 1024, quick)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
    },
  )
  expect(server.ranges()).toEqual([null, 'bytes=8-', null])
})

test('a download that keeps stalling gives up with what was slow and what to do', async () => {
  const server = await within(
    [body('stall', 8), body('stall', 8)],
    async (base, dir) => {
      const error = await downloadReleaseAsset(
        base,
        'asset',
        join(dir, 'asset'),
        1024,
        quick,
      ).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toContain('The download of asset from 127.0.0.1')
      expect(message).toContain('stalled: no data for')
      expect(message).toContain(`8 B of ${BODY.length} B arrived`)
      expect(message).toContain('run the command again')
    },
  )
  // The first attempt brought bytes; the ones after it brought none.
  expect(server.requests.length).toBe(DOWNLOAD_ATTEMPTS)
})

test('a server that never answers is a stall too', async () => {
  const server = await within([() => {}], async (base, dir) => {
    await expect(
      downloadReleaseAsset(base, 'asset', join(dir, 'asset'), 1024, quick),
    ).rejects.toThrow('stalled')
  })
  expect(server.requests.length).toBe(DOWNLOAD_ATTEMPTS)
})

test('a partial download is kept between runs and the next run resumes it', async () => {
  const server = await within(
    [body('stall', 16), body('stall', 16), body('stall', 16), body('end')],
    async (base, dir) => {
      const target = join(dir, 'asset')
      const partial = join(dir, 'asset.partial')
      const options = { ...quick, partial }
      await expect(
        downloadReleaseAsset(base, 'asset', target, 1024, options),
      ).rejects.toThrow('it resumes where it stopped')
      expect(readFileSync(partial, 'utf8')).toBe(BODY.slice(0, 16))
      expect(existsSync(target)).toBe(false)

      await downloadReleaseAsset(base, 'asset', target, 1024, options)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
      expect(existsSync(partial)).toBe(false)
    },
  )
  // A new run knows no ETag from the last, so it asks for the range alone.
  expect(server.ranges()).toEqual([null, 'bytes=16-', 'bytes=16-', 'bytes=16-'])
})

test('a content coding the client did not ask for is decoded, its lengths not trusted, and never resumed', async () => {
  const gzipped = Bun.gzipSync(Buffer.from(BODY))
  const encoded =
    (cut: boolean): Answer =>
    (socket) => {
      socket.write(
        head(StatusCodes.OK, {
          'content-length': gzipped.length,
          'content-encoding': 'gzip',
        }),
      )
      if (!cut) {
        socket.end(gzipped)
        return
      }
      socket.write(gzipped.subarray(0, gzipped.length - 4))
      setTimeout(() => socket.resetAndDestroy(), 50)
    }
  const server = await within(
    [encoded(true), encoded(false)],
    async (base, dir) => {
      const target = join(dir, 'asset')
      await downloadReleaseAsset(base, 'asset', target, 1024, quick)
      expect(readFileSync(target, 'utf8')).toBe(BODY)
    },
  )
  expect(server.ranges()).toEqual([null, null])
  for (const request of server.requests)
    expect(request).toMatch(/^accept-encoding: identity\r$/im)
})

test('a 5xx answer is tried again, a bounded number of times', async () => {
  const server = await within(
    [answer(StatusCodes.SERVICE_UNAVAILABLE)],
    async (base, dir) => {
      await expect(
        downloadReleaseAsset(base, 'asset', join(dir, 'asset'), 1024, quick),
      ).rejects.toThrow('Release asset asset unavailable: 127.0.0.1')
    },
  )
  expect(server.requests.length).toBe(DOWNLOAD_ATTEMPTS)
})

test('a missing asset, an over-budget one and an existing target are final', async () => {
  const missing = await within(
    [answer(StatusCodes.NOT_FOUND)],
    async (base, dir) => {
      await expect(
        downloadReleaseAsset(base, 'asset', join(dir, 'a'), 1024, quick),
      ).rejects.toThrow('Release asset asset unavailable')
    },
  )
  expect(missing.requests.length).toBe(1)

  const large = await within(
    [answer(StatusCodes.OK, BODY)],
    async (base, dir) => {
      await expect(
        downloadReleaseAsset(base, 'asset', join(dir, 'b'), 4, quick),
      ).rejects.toThrow('exceeds the staging budget')
      expect(existsSync(join(dir, 'b'))).toBe(false)

      const existing = join(dir, 'c')
      writeFileSync(existing, 'kept')
      await expect(
        downloadReleaseAsset(base, 'asset', existing, 1024, quick),
      ).rejects.toThrow()
      expect(readFileSync(existing, 'utf8')).toBe('kept')
    },
  )
  expect(large.requests.length).toBe(2)
})

test('an existing target survives a transient failure before the answer that would replace it', async () => {
  const server = await within(
    [answer(StatusCodes.SERVICE_UNAVAILABLE), answer(StatusCodes.OK, BODY)],
    async (base, dir) => {
      const existing = join(dir, 'asset')
      writeFileSync(existing, 'kept')
      await expect(
        downloadReleaseAsset(base, 'asset', existing, 1024, quick),
      ).rejects.toThrow()
      expect(readFileSync(existing, 'utf8')).toBe('kept')
    },
  )
  expect(server.requests.length).toBe(2)
})

/** An output that records what is written, and a clock the test moves. A terminal here has no
 * colour, so the test reads its words. */
function recorder(isTTY: boolean) {
  let time = 0
  const written: string[] = []
  const progress = streamProgress(
    { isTTY, columns: 120, write: (text: string) => written.push(text) },
    () => time,
    { TERM: 'xterm-256color', NO_COLOR: '1' },
  )
  return {
    progress,
    written,
    at: (ms: number) => {
      time = ms
    },
  }
}
test('without a terminal, progress is plain lines a few seconds apart', () => {
  const r = recorder(false)
  const total = 556_000_000
  r.progress.transfer('bundle.tar.gz', 0, total)
  for (let second = 1; second <= 12; second++) {
    r.at(second * SECOND_MS)
    r.progress.transfer('bundle.tar.gz', second * 2_000_000, total)
  }
  r.progress.note('Unpacking the host bundle')
  expect(r.written).toEqual([
    'Downloading bundle.tar.gz: 0 B of 556.0 MB (0%)\n',
    'Downloading bundle.tar.gz: 10.0 MB of 556.0 MB (1%), 2.0 MB/s, about 5 min left\n',
    'Downloading bundle.tar.gz: 20.0 MB of 556.0 MB (3%), 2.0 MB/s, about 4 min left\n',
    'Unpacking the host bundle\n',
  ])
})

test('on a terminal, a transfer redraws one line and a note keeps it', () => {
  const r = recorder(true)
  r.progress.transfer('bundle.tar.gz', 0, 2_000_000, 'the bundle')
  r.at(SECOND_MS)
  r.progress.transfer('bundle.tar.gz', 1_000_000, 2_000_000, 'the bundle')
  r.progress.note('Stalled; trying again')
  r.at(2 * SECOND_MS)
  r.progress.transfer('bundle.tar.gz', 2_000_000, 2_000_000, 'the bundle')
  r.progress.transferred(
    'bundle.tar.gz',
    2_000_000,
    2 * SECOND_MS,
    'the bundle',
  )
  const bar = (filled: number) => '━'.repeat(filled) + '─'.repeat(20 - filled)
  expect(r.written).toEqual([
    `\r\x1b[K  ⠋ Downloading the bundle  ${bar(0)}   0%  0 B of 2.0 MB`,
    `\r\x1b[K  ⠋ Downloading the bundle  ${bar(10)}  50%  1.0 MB of 2.0 MB · 1.0 MB/s · about 1 s left  1 s`,
    '\r\x1b[K',
    '  · Stalled; trying again\n',
    `\r\x1b[K  ⠋ Downloading the bundle  ${bar(10)}  50%  1.0 MB of 2.0 MB · 1.0 MB/s · about 1 s left  1 s`,
    `\r\x1b[K  ⠋ Downloading the bundle  ${bar(20)} 100%  2.0 MB of 2.0 MB · 1.0 MB/s  2 s`,
    '\r\x1b[K',
    '  ✓ Downloaded the bundle  2.0 MB                          2.0 s\n',
  ])
})

test('on a terminal, a step shows its share and time and leaves a checked line', () => {
  const r = recorder(true)
  const step = r.progress.step('Unpacking the bundle', 'Unpacked the bundle')
  r.at(SECOND_MS)
  step.advance(0.25, 'checking every entry')
  r.at(2500)
  step.done('3 entries')
  const failed = r.progress.step('Starting', 'Started')
  failed.fail()
  failed.done()
  expect(r.written).toEqual([
    '\r\x1b[K  ⠋ Unpacking the bundle  ',
    `\r\x1b[K  ⠋ Unpacking the bundle  ${'━'.repeat(5)}${'─'.repeat(15)}  25%  checking every entry  1 s`,
    '\r\x1b[K',
    '  ✓ Unpacked the bundle  3 entries                         2.5 s\n',
    '\r\x1b[K  ⠋ Starting  ',
    '\r\x1b[K',
    '  ✗ Starting                                               0.0 s\n',
  ])
})

test('without a terminal, a step is its name on a line of its own', () => {
  const r = recorder(false)
  const step = r.progress.step('Unpacking the bundle', 'Unpacked the bundle')
  step.advance(0.5, 'writing files')
  step.done('3 entries')
  r.progress.transferred('bundle.tar.gz', 2_000_000, 2 * SECOND_MS)
  expect(r.written).toEqual([
    'Unpacking the bundle\n',
    'Downloaded bundle.tar.gz (2.0 MB in 2 s)\n',
  ])
})

test('a release is newer by its first differing part, compared as numbers', () => {
  expect(newerRelease('0.3.3', '0.3.2')).toBe(true)
  expect(newerRelease('0.10.0', '0.9.9')).toBe(true)
  expect(newerRelease('1.0.0', '0.99.99')).toBe(true)
  expect(newerRelease('0.3.2', '0.3.2')).toBe(false)
  expect(newerRelease('0.3.2', '0.3.3')).toBe(false)
  expect(newerRelease('0.9.9', '0.10.0')).toBe(false)
})

test('SemVer prereleases sort nightlies strictly before their matching stable version', () => {
  expect(isReleaseVersion('0.3.5-nightly.20261208.1')).toBe(true)
  expect(isNightlyVersion('0.3.5-nightly.20261208.1')).toBe(true)
  expect(isNightlyVersion('0.3.5')).toBe(false)
  expect(isNightlyVersion('0.3.5-rc.1')).toBe(false)
  for (const bad of [
    '0.3.5-',
    '0.3.5-01',
    '0.3.5+1',
    '03.5.0',
    'v0.3.5',
    ' 0.3.5',
    'dev',
  ]) {
    expect(isReleaseVersion(bad)).toBe(false)
  }
  const ordered = [
    '0.3.4',
    '0.3.5-nightly.20261208.1',
    '0.3.5-nightly.20261208.2',
    '0.3.5',
    '0.4.0-alpha.1',
    '0.4.0-alpha.beta',
    '0.4.0-rc.1',
    '0.4.0',
    '0.10.0',
  ]
  for (let i = 0; i < ordered.length - 1; i++) {
    const older = ordered[i] as string
    const newer = ordered[i + 1] as string
    expect(newerRelease(newer, older)).toBe(true)
    expect(newerRelease(older, newer)).toBe(false)
    expect(compareReleaseVersion(older, older)).toBe(0)
  }
  expect(expectedPythonVersion('0.3.4')).toBe('0.3.4')
  expect(expectedPythonVersion('0.3.5-nightly.20261208.1')).toBe(
    '0.3.5.dev20261208000001',
  )
  expect(expectedPythonVersion('0.3.5-nightly.20261208.42')).toBe(
    '0.3.5.dev20261208000042',
  )
})

test('signed bundle, server, and bootstrap statements accept nightly SemVer versions', () => {
  const nightly = '0.3.5-nightly.20261208.1'
  const digest = 'ab'.repeat(32)
  expect(bundleStatement(nightly, digest)).toBe(
    `hermitbox host bundle\n${nightly}\n${digest}\n`,
  )
  const hashes = new Map(RELEASE_FILES.map((name) => [name, digest]))
  expect(serverManifest(nightly, 'x64', hashes)).toContain(
    `hermitbox server assets\n${nightly}\nx64\n`,
  )
  const statement = bootstrapStatement(nightly, digest)
  expect(statement).toBe(`hermitbox join bootstrap\n${nightly}\n${digest}\n`)
  const { privateKey, publicKey } = generateKeyPairSync(RELEASE_KEY_TYPE)
  const [maj, min, pat] = HERMITBOX_VERSION.split('.').map(Number)
  const newerNightly = `${maj}.${min}.${(pat ?? 0) + 1}-nightly.20261208.1`
  const signature = signRelease(
    privateKey,
    Buffer.from(bootstrapStatement(newerNightly, digest)),
  ).toString('hex')
  const verified = verifyBootstrapOffer(
    { version: newerNightly, sha256: digest, signature },
    publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  )
  expect(verified.version).toBe(newerNightly)
})

test('selectedRelease resolves nightly and stable channels against GitHub releases', async () => {
  const realFetch = globalThis.fetch
  const realBase = process.env.HERMITBOX_RELEASE_BASE_URL
  delete process.env.HERMITBOX_RELEASE_BASE_URL
  try {
    let seenUrl = ''
    globalThis.fetch = (async (input: string | URL | Request) => {
      seenUrl = typeof input === 'string' ? input : input.toString()
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v0.3.6-nightly.20261208.1',
            prerelease: true,
            draft: true,
          },
          {
            tag_name: 'v0.3.5-nightly.20261208.2',
            prerelease: true,
            draft: false,
          },
          {
            tag_name: 'v0.3.5-nightly.20261208.1',
            prerelease: true,
            draft: false,
          },
          { tag_name: 'v0.3.4', prerelease: false, draft: false },
        ]),
        { status: StatusCodes.OK },
      )
    }) as unknown as typeof fetch
    const picked = await selectedRelease(true, undefined, 'nightly')
    expect(seenUrl).toBe(
      'https://api.github.com/repos/hermitbox/hermitbox/releases?per_page=30',
    )
    expect(picked).toEqual({
      version: '0.3.5-nightly.20261208.2',
      base: 'https://github.com/hermitbox/hermitbox/releases/download/v0.3.5-nightly.20261208.2',
    })

    // A newer stable release supersedes older nightlies when on the nightly channel.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          {
            tag_name: 'v0.3.5-nightly.20261208.2',
            prerelease: true,
            draft: false,
          },
          { tag_name: 'v0.3.5', prerelease: false, draft: false },
        ]),
        { status: StatusCodes.OK },
      )) as unknown as typeof fetch
    const superseded = await selectedRelease(true, undefined, 'nightly')
    expect(superseded.version).toBe('0.3.5')

    // Missing nightly releases fail instead of falling back in silence.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          { tag_name: 'v0.3.4', prerelease: false, draft: false },
        ]),
        { status: StatusCodes.OK },
      )) as unknown as typeof fetch
    await expect(selectedRelease(true, undefined, 'nightly')).rejects.toThrow(
      'No nightly release is published yet',
    )

    globalThis.fetch = (async (input: string | URL | Request) => {
      seenUrl = typeof input === 'string' ? input : input.toString()
      return new Response(JSON.stringify({ tag_name: 'v0.3.4' }), {
        status: StatusCodes.OK,
      })
    }) as unknown as typeof fetch
    const stable = await selectedRelease(true, undefined, 'stable')
    expect(seenUrl).toBe(
      'https://api.github.com/repos/hermitbox/hermitbox/releases/latest',
    )
    expect(stable.version).toBe('0.3.4')
  } finally {
    globalThis.fetch = realFetch
    if (realBase !== undefined)
      process.env.HERMITBOX_RELEASE_BASE_URL = realBase
  }
})

test('upgrade validates --channel choices', async () => {
  await expect(
    upgrade(['--preset', 'user', '--channel', 'beta']),
  ).rejects.toThrow('--channel must be stable or nightly')
})

test('shouldSwitchFromNightly preserves superseding stable enrollment on ordinary up', () => {
  expect(
    shouldSwitchFromNightly(
      { version: '0.3.5', channel: 'nightly' },
      '0.3.5',
      undefined,
    ),
  ).toBe(false)
  expect(
    shouldSwitchFromNightly(
      { version: '0.3.5', channel: 'nightly' },
      '0.3.5',
      'stable',
    ),
  ).toBe(true)
  expect(
    shouldSwitchFromNightly(
      { version: '0.3.5-nightly.20261208.1', channel: 'nightly' },
      '0.3.4',
      undefined,
    ),
  ).toBe(true)
  expect(
    shouldSwitchFromNightly(
      { version: '0.3.5', channel: 'nightly' },
      '0.3.6',
      undefined,
    ),
  ).toBe(true)
  expect(
    shouldSwitchFromNightly(
      { version: '0.3.5-nightly.20261208.1', channel: 'nightly' },
      '0.3.5-nightly.20261208.2',
      undefined,
    ),
  ).toBe(false)
})
