// SPDX-License-Identifier: Apache-2.0
/** The box demo's limits, its make request, the shell inside the computer, the page's words and
 * the Worker's cookie and origin rules. */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_S, SECOND_MS } from '../../../control/src/durations.ts'
import { agoText, commandLine, splitVerb, took } from '../public/words.js'
import { endsAt, makeRequest } from '../src/computer.ts'
import { readPageFrame, toAgent } from '../src/frames.ts'
import {
  entrypoint,
  environment,
  HOME,
  OSC_VERB,
  PROFILE,
  quoted,
  serveFile,
  stopLine,
} from '../src/inside.ts'
import {
  admit,
  counts,
  DEFAULT_LIMITS,
  emptyLedger,
  forget,
  MAX_AGE_S,
  MAX_KEEP_S,
  readLimits,
  record,
  rest,
} from '../src/limits.ts'
import type { Env, Namespace } from '../src/runtime.ts'
import { HIGHEST_PORT, readPort, readServe } from '../src/serve.ts'
import worker, {
  computerId,
  cookie,
  fromPage,
  sameOrigin,
} from '../src/worker.ts'

const limits = { ...DEFAULT_LIMITS, awake: 2, kept: 3, startsPerWindow: 2 }
const NOW = 1_000_000_000

describe('limits', () => {
  test('a variable lowers a limit but never raises the keep past its ceilings', () => {
    expect(readLimits({ BOX_AWAKE: '7' }).awake).toBe(7)
    expect(readLimits({ BOX_AWAKE: 'lots' }).awake).toBe(DEFAULT_LIMITS.awake)
    expect(readLimits({ BOX_MAX_AGE_S: String(30 * DAY_S) }).maxAgeS).toBe(
      MAX_AGE_S,
    )
    expect(readLimits({ BOX_KEEP_S: String(9 * DAY_S) }).keepS).toBe(MAX_KEEP_S)
    expect(readLimits({ BOX_KEEP_S: '600', BOX_MAX_AGE_S: '60' }).keepS).toBe(
      60,
    )
  })

  test('awake computers are capped, and one already awake is let in again', () => {
    let ledger = emptyLedger()
    for (const computer of ['a', 'b'])
      ledger = record(
        ledger,
        limits,
        { computer, endsAt: NOW + 1000 },
        { address: computer, fresh: true },
        NOW,
      )
    const third = { computer: 'c', address: 'c', fresh: true }
    expect(admit(ledger, limits, third, NOW)).toBe('awake_full')
    expect(
      admit(ledger, limits, { ...third, computer: 'a', fresh: false }, NOW),
    ).toBeUndefined()
    ledger = rest(ledger, 'a', NOW + 1000)
    expect(admit(ledger, limits, third, NOW)).toBeUndefined()
    expect(counts(ledger, limits, NOW)).toEqual({
      awake: 1,
      kept: 2,
      awakeCap: 2,
      keptCap: 3,
    })
  })

  test('a sleeping computer still counts as kept until it ends or is deleted', () => {
    let ledger = emptyLedger()
    for (const computer of ['a', 'b', 'c']) {
      ledger = record(
        ledger,
        limits,
        { computer, endsAt: NOW + 1000 },
        { address: computer, fresh: true },
        NOW,
      )
      ledger = rest(ledger, computer, NOW + 1000)
    }
    const fresh = { computer: 'd', address: 'd', fresh: true }
    expect(admit(ledger, limits, fresh, NOW)).toBe('kept_full')
    expect(admit(ledger, limits, fresh, NOW + 1000)).toBeUndefined()
    expect(admit(forget(ledger, 'b'), limits, fresh, NOW)).toBeUndefined()
  })

  test('one address makes only so many computers in a window', () => {
    let ledger = emptyLedger()
    for (const computer of ['a', 'b']) {
      ledger = record(
        ledger,
        limits,
        { computer, endsAt: NOW + 1000 },
        { address: 'same', fresh: true },
        NOW,
      )
      ledger = rest(ledger, computer, NOW + 1000)
    }
    const again = { computer: 'c', address: 'same', fresh: true }
    expect(admit(ledger, limits, again, NOW)).toBe('rate_limited')
    expect(admit(ledger, limits, again, NOW + limits.windowMs)).toBeUndefined()
  })

  test('a computer ends a day after its last visit, a week after it was made', () => {
    const madeAt = NOW
    expect(endsAt({ madeAt, usedAt: madeAt }, DEFAULT_LIMITS)).toBe(
      madeAt + DAY_S * SECOND_MS,
    )
    const late = madeAt + 7 * DAY_S * SECOND_MS - SECOND_MS
    expect(endsAt({ madeAt, usedAt: late }, DEFAULT_LIMITS)).toBe(
      madeAt + 7 * DAY_S * SECOND_MS,
    )
  })
})

describe('make request', () => {
  test('requires its limits enforced, reaches registries only and deletes itself', () => {
    const request = makeRequest(DEFAULT_LIMITS)
    expect(request.require).toEqual([
      'memory-limit',
      'cpu-limit',
      'private-pids',
    ])
    expect(request.resources).toEqual({
      cpuMillis: DEFAULT_LIMITS.cpuMillis,
      memoryMb: DEFAULT_LIMITS.memoryMb,
      pidsLimit: DEFAULT_LIMITS.pidsLimit,
    })
    expect(request.egress?.allow).toContain('pypi.org')
    expect(request.egress?.allow).not.toContain('*')
    expect(request.ttl).toBe(DEFAULT_LIMITS.maxAgeS)
    expect(request.idle).toBe(DEFAULT_LIMITS.idleS)
    expect(request.image).toMatch(/@sha256:[0-9a-f]{64}$/)
    expect(request.env?.ENV).toBe(PROFILE)
  })
})

/** The bash startup file the entrypoint writes, read back from the entrypoint itself. */
function bashrc() {
  const boot = entrypoint()[2] ?? ''
  const written = boot.match(/echo (\S+) \| base64 -d > \/tmp\/\.box\/bashrc/)
  if (!written?.[1]) throw new Error('the entrypoint writes no bashrc')
  return atob(written[1])
}

describe('inside the computer', () => {
  test('`hermitbox` in bash prints the escape the page reads back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-'))
    const rc = join(dir, 'bashrc')
    writeFileSync(rc, bashrc())
    const work = join(dir, "it's here")
    const run = Bun.spawnSync(
      [
        'bash',
        '-c',
        `mkdir -p "$1" && cd "$1" && . "$2" && hermitbox serve 8000 python3 -m http.server 8000`,
        'bash',
        work,
        rc,
      ],
      { env: { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin' } },
    )
    expect(run.exitCode).toBe(0)
    const out = run.stdout.toString()
    const printed = out.match(
      new RegExp(`^\\x1b\\]${OSC_VERB};([A-Za-z0-9+/=]+)\\x07$`),
    )
    expect(printed?.[1]).toBeDefined()
    expect(splitVerb(printed?.[1] ?? '')).toEqual({
      cwd: work,
      name: 'serve',
      args: ['8000', 'python3', '-m', 'http.server', '8000'],
    })
  })

  test('a saved server starts in its folder, whatever its name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-'))
    const folder = join(dir, "a 'quoted' $folder")
    const file = join(dir, 'serve')
    writeFileSync(file, serveFile(folder, 'pwd'))
    const run = Bun.spawnSync([
      'sh',
      '-c',
      `mkdir -p ${quoted(folder)} && sh ${quoted(file)}`,
    ])
    expect(run.stdout.toString().trim()).toBe(folder)
  })

  test('a served command keeps each argument whole, and one argument is a shell line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-'))
    const file = join(dir, 'serve')
    const run = (args: string[]) => {
      writeFileSync(file, serveFile(dir, commandLine(args)))
      return Bun.spawnSync(['sh', file]).stdout.toString()
    }
    expect(run(['printf', '[%s]', '--directory', "my 'site'", '$HOME'])).toBe(
      "[--directory][my 'site'][$HOME]",
    )
    expect(run(['echo one && echo two'])).toBe('one\ntwo\n')
  })

  test("stopping a server stops its whole process group in the image's sh", () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-'))
    const line = stopLine(8000).replaceAll('/tmp/.box/', `${dir}/`)
    const started = Bun.spawnSync([
      'sh',
      '-c',
      `setsid sh -c 'echo $$ > "$1"; sleep 300 & exec sleep 301' sh ${quoted(`${dir}/8000.pid`)} >/dev/null 2>&1 & sleep 0.5; cat ${quoted(`${dir}/8000.pid`)}`,
    ])
    const group = started.stdout.toString().trim()
    expect(group).toMatch(/^\d+$/)
    const alive = () =>
      Bun.spawnSync(['sh', '-c', `kill -0 -${group}`]).exitCode === 0
    expect(alive()).toBe(true)
    const stopped = Bun.spawnSync(['sh', '-c', line])
    expect(stopped.exitCode).toBe(0)
    expect(alive()).toBe(false)
  })

  test('home and installs live under the kept folder', () => {
    const env = environment()
    expect(env.HOME).toBe(HOME)
    expect(env.PATH?.startsWith(`${HOME}/.local/bin:`)).toBe(true)
    expect(env.NPM_CONFIG_PREFIX).toBe(`${HOME}/.local`)
  })
})

describe('serve requests', () => {
  test('a port is a whole number in the unprivileged range', () => {
    expect(readPort('8000')).toBe(8000)
    for (const bad of ['80', '0', String(HIGHEST_PORT + 1), 'web', '80.5'])
      expect(() => readPort(bad)).toThrow(/A port is a number/)
  })

  test('a command comes with the absolute folder it was typed in', () => {
    expect(
      readServe({ port: 8000, command: ' npm start ', cwd: '/data/home/app' }),
    ).toEqual({ port: 8000, command: 'npm start', cwd: '/data/home/app' })
    expect(() =>
      readServe({ port: 8000, command: 'x', cwd: 'relative' }),
    ).toThrow()
    expect(() =>
      readServe({ port: 8000, command: 'a\0b', cwd: '/data/home' }),
    ).toThrow()
  })
})

describe('the page', () => {
  test('writes waits and absences in words', () => {
    expect(took(493)).toBe('493 ms')
    expect(took(1660)).toBe('1.66 s')
    expect(agoText(9 * SECOND_MS)).toBe('9 s')
    expect(agoText(62 * 60 * SECOND_MS)).toBe('1 h 2 min')
    expect(agoText(DAY_S * SECOND_MS)).toBe('a day')
    expect(agoText(3 * DAY_S * SECOND_MS)).toBe('3 days')
  })

  test('an unreadable escape asks for help instead of failing', () => {
    expect(splitVerb('%%%')).toEqual({ cwd: '', name: 'help', args: [] })
  })

  test('terminal frames pass keys and sizes only', () => {
    expect(readPageFrame('{"type":"stdin","data":"ls\\r"}')).toEqual({
      type: 'stdin',
      data: 'ls\r',
    })
    expect(readPageFrame('{"type":"exec","command":"rm"}')).toBeUndefined()
    expect(toAgent({ type: 'stdin', data: 'é' })).toEqual({
      type: 'stdin',
      bytes: btoa(String.fromCharCode(...new TextEncoder().encode('é'))),
    })
  })
})

describe('the Worker', () => {
  const computers = {
    idFromString(text: string) {
      if (!/^[0-9a-f]{64}$/.test(text)) throw new Error('not an id')
      return { toString: () => text }
    },
  } as unknown as Namespace
  const id = 'a'.repeat(64)

  test('the cookie names a computer for as long as one may be kept', () => {
    const set = cookie(computers.idFromString(id), DEFAULT_LIMITS)
    expect(set.startsWith(`__Host-box_computer=${id};`)).toBe(true)
    expect(set).toContain('Path=/;')
    expect(set).not.toContain('Domain')
    expect(set).toContain(`Max-Age=${DEFAULT_LIMITS.maxAgeS}`)
    expect(set).toContain('HttpOnly')
    expect(set).toContain('Secure')
    expect(set).toContain('SameSite=Strict')
    const request = new Request('https://box.example/api/state', {
      headers: { cookie: `other=1; __Host-box_computer=${id}` },
    })
    expect(computerId(request, computers)?.toString()).toBe(id)
    const forged = new Request('https://box.example/api/state', {
      headers: { cookie: '__Host-box_computer=../../x' },
    })
    expect(computerId(forged, computers)).toBeUndefined()
    const tossed = new Request('https://box.example/api/state', {
      headers: { cookie: `box_computer=${id}` },
    })
    expect(computerId(tossed, computers)).toBeUndefined()
  })

  test('only the page itself may drive a computer', () => {
    const from = (origin: string | null) =>
      new Request('https://box.example/api/serve', {
        method: 'POST',
        headers: origin ? { origin } : {},
      })
    expect(sameOrigin(from('https://box.example'))).toBe(true)
    expect(sameOrigin(from(null))).toBe(true)
    expect(sameOrigin(from('https://elsewhere.example'))).toBe(false)
  })

  test('a change comes from the page itself, never from a link or a sibling site', () => {
    const call = (method: string, origin: string | null, path = 'delete') =>
      new Request(`https://box.example/api/${path}`, {
        method,
        headers: origin ? { origin } : {},
      })
    expect(fromPage(call('POST', 'https://box.example'), 'delete')).toBe(true)
    expect(fromPage(call('GET', null), 'delete')).toBe(false)
    expect(fromPage(call('GET', 'https://box.example'), 'delete')).toBe(false)
    expect(fromPage(call('POST', null), 'serve')).toBe(false)
    expect(fromPage(call('POST', 'https://a.sibling.example'), 'sleep')).toBe(
      false,
    )
    expect(
      fromPage(call('GET', 'https://box.example', 'terminal'), 'terminal'),
    ).toBe(true)
    expect(
      fromPage(
        call('GET', 'https://a.sibling.example', 'terminal'),
        'terminal',
      ),
    ).toBe(false)
  })

  test('no other page may frame the page or an answer', async () => {
    const env = {
      COMPUTERS: computers,
      CAPACITY: computers,
      ASSETS: { fetch: async () => new Response('page') },
    } as unknown as Env
    for (const path of ['/', '/api/state']) {
      const response = await worker.fetch(
        new Request(`https://box.example${path}`),
        env,
      )
      expect(response.headers.get('content-security-policy')).toBe(
        "frame-ancestors 'none'",
      )
      expect(response.headers.get('x-frame-options')).toBe('DENY')
    }
    const headers = await Bun.file(
      new URL('../public/_headers', import.meta.url),
    ).text()
    expect(headers).toContain("Content-Security-Policy: frame-ancestors 'none'")
    expect(headers).toContain('X-Frame-Options: DENY')
  })
})
