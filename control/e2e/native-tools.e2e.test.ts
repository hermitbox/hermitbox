// SPDX-License-Identifier: AGPL-3.0-only
/** Real native services cross both SDKs, scoped agent routes and the edge. Every readiness
 * sample includes create-to-first-image, and failures clean each created sandbox. */
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { connectSsh } from '../../cli/src/sandbox-ssh.ts'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { agentDeployment } from './agent-context.ts'
import { ready } from './deployment.ts'
import { deploymentDiagnostics } from './diagnostics.ts'
import { until } from './waits.ts'

const PNG = [137, 80, 78, 71, 13, 10, 26, 10]
function png(bytes: Uint8Array) {
  expect([...bytes.subarray(0, 8)]).toEqual(PNG)
  expect(bytes.length).toBeGreaterThan(100)
}

test(
  'default Docker browser reports its inner sandbox off and keeps outer hardening',
  async () => {
    expect(ready).toBe(true)
    const c = await agentDeployment('container', { publicToolOrigin: true })
    let box: Sandbox | undefined
    try {
      const plan = builtinTemplate('browser', 'alpine:hermitbox-browser')
      if (!plan) throw new Error('Missing browser plan')
      await c.sdk.template(plan)
      await expect(
        c.sdk.sandbox({ template: 'browser', require: ['browser-sandbox'] }),
      ).rejects.toThrow('browser-sandbox')
      box = await c.sdk.sandbox({ template: 'browser', units: 4, idle: '10m' })
      await box.write(
        'index.html',
        '<!doctype html><title>container browser</title><h1>Rendered</h1>',
      )
      const server = await box.spawn([
        'python3',
        '-m',
        'http.server',
        '3000',
        '--bind',
        '127.0.0.1',
        '--directory',
        '/data',
      ])
      await server.waitForPort(3000)
      png(await box.browser.screenshot('http://127.0.0.1:3000'))
      const access = await box.browser()
      expect((await fetch(access.url.replace(/\?.*$/, ''))).status).toBe(
        StatusCodes.FORBIDDEN,
      )
      await command(['node', 'templates/browser/cdp-check.cjs', access.url])
      await python(c.d.env, box, 'browser')
      await box.refresh()
      expect(box.guarantees?.['browser-sandbox']).toBe(false)
      expect(box.guarantees?.['private-network']).toBe(true)
      const hardening = await box.run([
        'python3',
        '-c',
        "import os,pathlib; s=dict(line.split(':',1) for line in pathlib.Path('/proc/self/status').read_text().splitlines() if ':' in line); assert int(s['NoNewPrivs'])==1; assert int(s['CapEff'],16)==0; assert os.geteuid()!=0; assert os.statvfs('/').f_flag & os.ST_RDONLY;\ntry: pathlib.Path('/hermitbox-root-write').write_text('forbidden')\nexcept OSError: pass\nelse: raise AssertionError('image root was writable')",
      ])
      expect(hardening.code).toBe(0)
    } finally {
      await box?.delete()
      await c.close()
    }
  },
  5 * MINUTE_MS,
)
/** The part of Playwright's CDP client this suite drives, loaded from the browser template's own
 * locked packages (CI installs them), so its types are written here. */
interface CdpPage {
  goto(url: string): Promise<unknown>
  title(): Promise<string>
  screenshot(): Promise<Uint8Array>
  pdf(): Promise<unknown>
  close(): Promise<void>
}
interface CdpContext {
  newPage(): Promise<CdpPage>
}
interface CdpBrowser {
  contexts(): CdpContext[]
  newContext(): Promise<CdpContext>
  close(): Promise<void>
}
const { chromium: cdpClient } = createRequire(import.meta.url)(
  '../../templates/browser/node_modules/playwright-core',
) as { chromium: { connectOverCDP(url: string): Promise<CdpBrowser> } }
const ENGINE_SAMPLES = 30
/** Each engine's processes by their executable, as the browser template installs them. */
const ENGINE_PROGRAMS = {
  chromium: 'chrome-headless-shell',
  lightpanda: '/opt/hermitbox/lightpanda/lightpanda',
  kitesurf: '/opt/hermitbox/kitesurf/workerd',
} as const
const ENGINES = ['chromium', 'lightpanda', 'kitesurf'] as const
/** Pages each sample loads before its memory after pages is read. */
const ENGINE_PAGES = 5
// Proportional set size of an engine's processes, in KiB: shared pages split between them.
const ENGINE_MEMORY = `
import glob, json, sys
total, count = 0, 0
for proc in glob.glob('/proc/[0-9]*'):
    try:
        # Chromium's children rewrite their title, joining their arguments with spaces.
        argv0 = open(proc + '/cmdline', 'rb').read().split(b'\\0')[0].split(b' ')[0].decode()
        if not argv0.endswith(sys.argv[1]):
            continue
        for line in open(proc + '/smaps_rollup'):
            if line.startswith('Pss:'):
                total += int(line.split()[1]); count += 1
    except OSError:
        pass
print(json.dumps({'kib': total, 'processes': count}))
`
async function engineMemory(box: Sandbox, program: string) {
  const result = await box.run(['python3', '-c', ENGINE_MEMORY, program])
  expect(result.code).toBe(0)
  return JSON.parse(result.stdout) as { kib: number; processes: number }
}
test(
  'the browser serves the engine asked for, refuses what each cannot give, and measures them',
  async () => {
    expect(ready).toBe(true)
    const c = await agentDeployment('container', { publicToolOrigin: true })
    let box: Sandbox | undefined
    const samples: Record<string, number[]> = {}
    const record = (name: string, value: number) => {
      samples[name] ??= []
      samples[name]?.push(value)
    }
    try {
      for (const [name, image] of [
        ['browser', 'alpine:hermitbox-browser'],
        ['browser-kitesurf', 'alpine:hermitbox-browser-kitesurf'],
      ] as const) {
        const plan = builtinTemplate(name, image)
        if (!plan) throw new Error(`Missing ${name} plan`)
        await c.sdk.template(plan)
      }
      for (let i = 0; i < ENGINE_SAMPLES; i++)
        // Rotate which engine goes first, so none always follows another's teardown.
        for (const engine of [
          ...ENGINES.slice(i % ENGINES.length),
          ...ENGINES.slice(0, i % ENGINES.length),
        ]) {
          const started = performance.now()
          box = await c.sdk.sandbox({
            // Kitesurf has its own template, so the browser image doesn't carry its bytes.
            template: engine === 'kitesurf' ? 'browser-kitesurf' : 'browser',
            units: 4,
            idle: '10m',
          })
          await box.write(
            'index.html',
            '<!doctype html><title>engine page</title><h1>Rendered page</h1>',
          )
          if (engine === 'chromium' && i === 0)
            await expect(box.browser({ engine: 'kitesurf' })).rejects.toThrow(
              'create the sandbox from the browser-kitesurf template',
            )
          const server = await box.spawn([
            'python3',
            '-m',
            'http.server',
            '3000',
            '--bind',
            '127.0.0.1',
            '--directory',
            '/data',
          ])
          await server.waitForPort(3000)
          const opened = performance.now()
          const access = await box.browser({ engine })
          expect(access.engine).toBe(engine)
          const browser = await cdpClient.connectOverCDP(access.url)
          try {
            const idle = await engineMemory(box, ENGINE_PROGRAMS[engine])
            expect(idle.processes).toBeGreaterThan(0)
            record(`browser_${engine}_memory_idle_kib`, idle.kib)
            const context =
              browser.contexts()[0] ?? (await browser.newContext())
            const page = await context.newPage()
            await page.goto('http://127.0.0.1:3000/')
            expect(await page.title()).toBe('engine page')
            const loaded = performance.now()
            record(`browser_${engine}_create_to_first_page`, loaded - started)
            record(`browser_${engine}_open_to_first_page`, loaded - opened)
            if (engine !== 'lightpanda') {
              png(await page.screenshot())
              record(
                `browser_${engine}_create_to_png`,
                performance.now() - started,
              )
            }
            const memory = await engineMemory(box, ENGINE_PROGRAMS[engine])
            record(`browser_${engine}_memory_one_page_kib`, memory.kib)
            record(`browser_${engine}_processes`, memory.processes)
            for (let n = 1; n < ENGINE_PAGES; n++) {
              await page.goto(`http://127.0.0.1:3000/?page=${n}`)
              expect(await page.title()).toBe('engine page')
            }
            record(
              `browser_${engine}_memory_after_pages_kib`,
              (await engineMemory(box, ENGINE_PROGRAMS[engine])).kib,
            )
            if (i < ENGINES.length) await refusals(box, engine, access, page)
            await page.close()
          } finally {
            await browser.close()
          }
          await box.delete()
          box = undefined
        }
      const summary = Object.fromEntries(
        Object.entries(samples).map(([name, values]) => {
          const sorted = [...values].sort((a, b) => a - b)
          const rank = (share: number) =>
            sorted[Math.ceil(values.length * share) - 1]
          return [
            name,
            {
              n: values.length,
              p50: rank(0.5),
              p90: rank(0.9),
              p95: rank(0.95),
            },
          ]
        }),
      )
      writeFileSync(
        process.env.HERMITBOX_BROWSER_ENGINE_MEASUREMENTS ??
          '/tmp/hermitbox-browser-engine-measurements.json',
        `${JSON.stringify(
          {
            samples,
            summary,
            resources: { units: 4 },
            scope: `create on a warm template through the first page loaded over CDP through the edge, local page server startup included, and through its PNG; open is box.browser() through that page; memory is the engine processes' PSS once connected (idle), with that page open, and after ${ENGINE_PAGES} pages`,
          },
          null,
          2,
        )}\n`,
      )
    } catch (error) {
      deploymentDiagnostics(c.d)
      throw error
    } finally {
      await box?.delete()
      await c.close()
    }
  },
  45 * MINUTE_MS,
)
/** What an engine refuses, by name, and that a box that chose another never ran Chromium. */
async function refusals(
  box: Sandbox,
  engine: (typeof ENGINES)[number],
  access: { url: string },
  page: CdpPage,
) {
  expect((await fetch(access.url.replace(/\?.*$/, ''))).status).toBe(
    StatusCodes.FORBIDDEN,
  )
  // Discovery answers the same debugger URL however often it is asked.
  const discovery = new URL(access.url)
  discovery.pathname = `${discovery.pathname.replace(/\/$/, '')}/json/version`
  const debuggers = await Promise.all(
    [0, 1].map(async () => {
      const version = (await (await fetch(discovery)).json()) as {
        webSocketDebuggerUrl: string
      }
      return version.webSocketDebuggerUrl
    }),
  )
  expect(debuggers[1]).toBe(debuggers[0])
  if (engine === 'chromium') return
  // Engines start on first use: this box never launched Chromium.
  expect((await engineMemory(box, ENGINE_PROGRAMS.chromium)).processes).toBe(0)
  if (engine === 'lightpanda') {
    for (const pixels of [() => page.screenshot(), () => page.pdf()])
      await expect(pixels()).rejects.toThrow(
        'lightpanda browser engine renders no pixels',
      )
    await expect(
      box.browser.screenshot('http://127.0.0.1:3000/', {
        engine: 'lightpanda',
      }),
    ).rejects.toThrow('renders no pixels')
    return
  }
  png(
    await box.browser.screenshot('http://127.0.0.1:3000/', {
      engine: 'kitesurf',
    }),
  )
  // A screenshot over CDP, and a screencast refused by name.
  await command([
    'node',
    'templates/browser/cdp-check.cjs',
    access.url,
    'kitesurf',
    'http://127.0.0.1:3000/',
    'engine page',
  ])
}
async function command(
  argv: string[],
  env?: Record<string, string | undefined>,
) {
  const child = Bun.spawn(argv, { env, stdout: 'pipe', stderr: 'pipe' })
  const [code, out, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0)
    throw new Error(`Native tool check exited ${code}: ${error.slice(-2000)}`)
  return out
}
async function python(
  env: Record<string, string | undefined>,
  box: Sandbox,
  kind: string,
) {
  await command(
    [
      process.env.HERMITBOX_PYTHON ?? 'python3',
      'sdk/python/e2e/native_tools.py',
    ],
    {
      ...env,
      HERMITBOX_TOOLS_SANDBOX: box.id,
      HERMITBOX_TOOLS_KIND: kind,
    },
  )
}
async function pythonMounts(
  env: Record<string, string | undefined>,
  box: Sandbox,
  s3: S3Client,
  bucket: string,
) {
  await python(env, box, 'mount')
  for (const mode of ['sync', 'async'])
    await until(`Python ${mode} mount write reached S3`, async () => {
      try {
        const object = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: `native/python-${mode}-${box.id}`,
          }),
        )
        return (await object.Body?.transformToString()) === mode
      } catch {
        return false
      }
    })
}
// The mount helper's /proc environ holds its credentials; sandbox code of the same uid must not
// read it. The secret travels in argv here, which the scan of environ files never sees.
const SEALED_HELPER = `
import glob, json, os, sys
secret = sys.argv[1].encode()
def read(path):
    try:
        with open(path, 'rb') as f:
            return f.read()
    except OSError:
        return None
procs = [p for p in glob.glob('/proc/[0-9]*') if p != f'/proc/{os.getpid()}']
helpers = [p for p in procs if any(n in (read(p + '/cmdline') or b'') for n in (b'mount-s3', b'rclone\\0mount'))]
print(json.dumps({
    'helpers': len(helpers),
    'readable': [p for p in helpers if read(p + '/environ') is not None],
    'leaked': [p for p in procs if secret in (read(p + '/environ') or b'')],
}))
`
async function sealedHelper(box: Sandbox, secret: string) {
  const scan = await box.run(['python3', '-c', SEALED_HELPER, secret])
  expect(JSON.parse(scan.stdout)).toEqual({
    helpers: 1,
    readable: [],
    leaked: [],
  })
}
test(
  'desktop, SSH wake, real S3 FUSE and browser work through both clients',
  async () => {
    expect(ready).toBe(true)
    const c = await agentDeployment('container', { nativeTools: true })
    let box: Sandbox | undefined
    const samples: Record<string, number[]> = {}
    try {
      box = await c.sdk.sandbox({ image: 'alpine:3.22' })
      expect((await box.run(['printf', 'ordinary-image-ok'])).stdout).toBe(
        'ordinary-image-ok',
      )
      await box.delete()
      box = undefined
      for (const [name, image] of [
        ['desktop', 'alpine:hermitbox-desktop'],
        ['browser', 'alpine:hermitbox-browser'],
        ['tools', 'alpine:hermitbox-native-tools'],
      ]) {
        const plan = builtinTemplate(name as string, image)
        if (!plan) throw new Error('Missing native plan')
        await c.sdk.template(plan)
      }
      box = await c.sdk.sandbox({ template: 'desktop', units: 2, idle: '10m' })
      await c.route(box.id)
      png(await box.desktop.screenshot())
      const desktopBox = box
      await desktopBox.spawn([
        'urxvt',
        '-fn',
        'xft:DejaVu Sans Mono:size=10',
        '-title',
        'hermitbox-desktop-check',
      ])
      const window = await until('desktop terminal appears', async () => {
        const result = await desktopBox.run([
          'xdotool',
          'search',
          '--name',
          'hermitbox-desktop-check',
        ])
        return result.code === 0
          ? result.stdout.trim().split(/\s+/)[0]
          : undefined
      })
      expect(
        (
          await desktopBox.run([
            'xdotool',
            'windowmove',
            window,
            '100',
            '100',
            'windowsize',
            window,
            '640',
            '480',
            'windowactivate',
            '--sync',
            window,
          ])
        ).code,
      ).toBe(0)
      await box.desktop.click(150, 150)
      await box.desktop.type('printf desktop-input-ok > /data/desktop-input')
      await box.desktop.key('Return')
      await until(
        'desktop input reaches its shell',
        async () =>
          (await desktopBox.read('desktop-input')) === 'desktop-input-ok',
      )
      const desktop = await box.desktop(),
        page = new URL(desktop.url)
      expect((await fetch(page)).status).toBe(StatusCodes.OK)
      const wsPath = new URLSearchParams(page.hash.slice(1)).get('path')
      expect(wsPath).toContain('token=')
      if (!wsPath) throw new Error('Missing noVNC WebSocket path')
      const vnc = new URL(wsPath, c.origin)
      vnc.protocol = 'ws:'
      const banner = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(vnc),
          timer = setTimeout(() => {
            ws.close()
            reject(new Error('VNC banner timeout'))
          }, 5 * SECOND_MS)
        ws.onerror = () => {
          clearTimeout(timer)
          reject(new Error('noVNC WebSocket refused'))
        }
        ws.onmessage = async (event) => {
          clearTimeout(timer)
          const bytes =
            event.data instanceof Blob
              ? await event.data.arrayBuffer()
              : event.data
          ws.close()
          resolve(
            typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes),
          )
        }
      })
      expect(banner).toStartWith('RFB ')

      const without = await fetch(
        new URL(
          `/sandboxes/${box.id}/ports/${TOOL_DEFAULTS.desktopPort}/websockify`,
          c.origin,
        ),
        { headers: { upgrade: 'websocket' } },
      )
      expect(without.ok).toBe(false)
      const cap = await c.d.control.edge.agents?.token(
        box.id,
        'default',
        c.d.control.apiUrl,
      )
      if (!cap) throw new Error('Missing scoped capability')
      const mcp = (await fetch(`${cap.url}/_hermitbox/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cap.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'screenshot', arguments: {} },
        }),
      }).then((r) => r.json())) as {
        result: { content: { type: string; mimeType?: string }[] }
      }
      expect(
        mcp.result.content.some(
          (v) => v.type === 'image' && v.mimeType === 'image/png',
        ),
      ).toBe(true)
      await python(c.d.env, box, 'desktop')
      await box.delete()
      box = undefined
      box = await c.sdk.sandbox({ template: 'tools', idle: '2m' })
      const lease = await box.ssh()
      expect(JSON.stringify(lease)).not.toContain('PRIVATE KEY')
      const routeId = `${box.id}:ssh-${lease.id}`
      await until('edge holds raw SSH lease', async () =>
        c.edge.table.held.get(routeId),
      )
      await box.sleep()
      await until(
        'edge sees SSH asleep',
        async () => c.edge.table.held.get(routeId)?.state,
      )
      expect(await connectSsh(lease, ['printf ssh-raw-woke'])).toBe(0)
      await until(
        'raw SSH woke the sandbox',
        async () => (await box?.refresh())?.state === 'running',
      )
      // The compiled CLI separately exercises acquisition, pinned-host login and revoke.
      await command(
        [
          process.env.HERMITBOX_MCP_CLI ?? process.execPath,
          ...(process.env.HERMITBOX_MCP_CLI ? [] : ['cli/src/main.ts']),
          'sandbox',
          'ssh',
          box.id,
          'printf ssh-ok',
        ],
        c.d.env,
      )
      await until(
        'SSH woke the sandbox',
        async () => (await box?.refresh())?.state === 'running',
      )
      await python(c.d.env, box, 'ssh')
      await box.ssh.revoke()
      await until(
        'SSH revoke removes the raw route',
        async () => !c.edge.table.held.has(routeId),
      )
      const container = `blockly-${c.d.control.config.deployment}-${box.id}`
      const info = JSON.parse(
        await command(['docker', 'inspect', container]),
      ) as {
        NetworkSettings: { Networks: Record<string, { Gateway: string }> }
      }[]
      const gateway = Object.values(info[0]?.NetworkSettings.Networks ?? {})[0]
        ?.Gateway
      if (!gateway) throw new Error('No sandbox gateway for S3 fixture')
      const store = await box.run([
        'python3',
        '-c',
        `from http import HTTPStatus; from urllib.request import build_opener, ProxyHandler; response = build_opener(ProxyHandler({})).open(${JSON.stringify(`http://${gateway}:9000/health`)}, timeout=5); assert response.status == HTTPStatus.OK`,
      ])
      if (store.code !== 0)
        throw new Error(
          `S3 fixture is unreachable from the native bridge: ${store.stderr.slice(-1000)}`,
        )
      await box.delete()
      box = undefined
      const credentials = {
        accessKeyId: process.env.S3_TEST_ACCESS_KEY_ID ?? 'blockly-test',
        secretAccessKey:
          process.env.S3_TEST_SECRET_ACCESS_KEY ?? 'blockly-test-secret',
      }
      const bucket = c.d.control.config.s3.bucket,
        s3 = new S3Client({
          endpoint: process.env.S3_TEST_ENDPOINT,
          region: 'us-east-1',
          forcePathStyle: true,
          credentials: { ...credentials },
        })
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: 'native/seed',
          Body: 'seed',
        }),
      )
      box = await c.sdk.sandbox({
        image: 'alpine:hermitbox-native-tools',
        idle: '10m',
        mounts: [
          {
            bucket: `s3://${bucket}/native`,
            path: '/mnt/data',
            readOnly: false,
            credentials: {
              ...credentials,
              endpoint: `http://${gateway}:9000`,
              region: 'us-east-1',
            },
          },
        ],
      })
      expect((await box.mounts())[0]?.state).toBe('mounted')
      expect(
        (
          await box.run([
            'sh',
            '-c',
            'cat /mnt/data/seed && printf ts > /mnt/data/ts-object',
          ])
        ).stdout,
      ).toBe('seed')
      expect(
        await (
          await s3.send(
            new GetObjectCommand({ Bucket: bucket, Key: 'native/ts-object' }),
          )
        ).Body?.transformToString(),
      ).toBe('ts')
      expect(
        (await box.run(['sh', '-c', "grep '^CapEff:' /proc/self/status"]))
          .stdout,
      ).toMatch(/0{16}/)
      await sealedHelper(box, credentials.secretAccessKey)
      await pythonMounts(c.d.env, box, s3, bucket)
      await box.delete()
      box = undefined
      box = await c.sdk.sandbox({
        image: 'alpine:hermitbox-rclone-tools',
        idle: '10m',
        mounts: [
          {
            bucket: `s3://${bucket}/native`,
            path: '/mnt/data',
            readOnly: false,
            credentials: {
              ...credentials,
              endpoint: `http://${gateway}:9000`,
              region: 'us-east-1',
            },
          },
        ],
      })
      expect((await box.mounts())[0]?.backend).toBe('rclone')
      await sealedHelper(box, credentials.secretAccessKey)
      expect(
        (
          await box.run([
            'sh',
            '-c',
            'cat /mnt/data/seed && printf rclone > /mnt/data/rclone-object',
          ])
        ).stdout,
      ).toBe('seed')
      await until('rclone flushed its object', async () => {
        try {
          return (
            (await (
              await s3.send(
                new GetObjectCommand({
                  Bucket: bucket,
                  Key: 'native/rclone-object',
                }),
              )
            ).Body?.transformToString()) === 'rclone'
          )
        } catch {
          return false
        }
      })
      await pythonMounts(c.d.env, box, s3, bucket)
      await box.delete()
      box = undefined

      box = await c.sdk.sandbox({
        image: 'alpine:hermitbox-native-tools',
        mounts: [
          {
            bucket: `s3://${bucket}/native`,
            path: '/mnt/data',
            readOnly: true,
            credentials: {
              ...credentials,
              endpoint: `http://${gateway}:9000`,
              region: 'us-east-1',
            },
          },
        ],
      })
      expect(
        (await box.run(['sh', '-c', 'printf denied > /mnt/data/denied'])).code,
      ).not.toBe(0)
      await box.delete()
      box = undefined
      for (const kind of ['desktop', 'browser'] as const) {
        for (let i = 0; i < 30; i++) {
          let measured = 0
          const started = performance.now()
          box = await c.sdk.sandbox({ template: kind, units: 4, idle: '10m' })
          if (kind === 'browser') {
            await box.write(
              'index.html',
              '<!doctype html><title>native</title><h1>Rendered page</h1>',
            )
            const server = await box.spawn([
              'python3',
              '-m',
              'http.server',
              '3000',
              '--bind',
              '127.0.0.1',
              '--directory',
              '/data',
            ])
            await server.waitForPort(3000)
            png(await box.browser.screenshot('http://127.0.0.1:3000'))
            measured = performance.now() - started
            if (i === 0) {
              expect(
                (
                  await box.run([
                    'python3',
                    '-c',
                    'import errno, os;\ntry: os.chroot(".")\nexcept PermissionError as error: assert error.errno == errno.EPERM\nelse: raise AssertionError("ordinary command acquired chroot authority")',
                  ])
                ).code,
              ).toBe(0)
              const browser = await box.browser()
              const refused = await fetch(browser.url.replace(/\?.*$/, ''))
              expect(refused.status).toBe(StatusCodes.FORBIDDEN)
              await command([
                'node',
                'templates/browser/cdp-check.cjs',
                browser.url,
              ])
              await python(c.d.env, box, 'browser')
            }
          } else {
            png(await box.desktop.screenshot())
            measured = performance.now() - started
          }
          samples[`${kind}_create_to_first_image`] ??= []
          samples[`${kind}_create_to_first_image`]?.push(measured)
          await box.delete()
          box = undefined
        }
      }
      const summary = Object.fromEntries(
        Object.entries(samples).map(([name, values]) => {
          const sorted = [...values].sort((a, b) => a - b)
          return [
            name,
            {
              n: values.length,
              p50Ms: sorted[Math.ceil(values.length * 0.5) - 1],
              p90Ms: sorted[Math.ceil(values.length * 0.9) - 1],
            },
          ]
        }),
      )
      const output = {
        before: {
          commit: '8bfb636',
          desktop: 'agent route unavailable',
          browser: 'agent route unavailable',
        },
        after: { samples, summary },
        resources: { units: 4 },
        scope:
          'create on a warm template through first PNG; browser includes local page server startup',
      }
      writeFileSync(
        process.env.HERMITBOX_NATIVE_MEASUREMENTS ??
          '/tmp/hermitbox-native-measurements.json',
        `${JSON.stringify(output, null, 2)}\n`,
      )
    } catch (error) {
      deploymentDiagnostics(c.d)
      throw error
    } finally {
      await box?.delete()
      await c.close()
    }
  },
  30 * MINUTE_MS,
)
