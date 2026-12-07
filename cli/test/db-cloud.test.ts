// SPDX-License-Identifier: AGPL-3.0-only
/** `hermitbox db link cloudflare` and its client against a stand-in for Cloudflare's API: the
 * migrations and upload form, the refusals that name a missing permission, the link file kept for
 * its user alone and never written through a link, unlink, link waiting for the Worker to serve,
 * and the token never shown. Not a live run: that needs a real account and token. */
import { afterEach, expect, test } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { MAIN_MODULE, pack } from '../../integrations/postgres/src/bundle.ts'
import {
  CloudflareRefused,
  cloudflare,
  link,
  linkPath,
  pendingMigrations,
  readLink,
  unlink,
  uploadForm,
  writeLink,
} from '../src/db-cloud.ts'
import { hostBridgePassword, shown, wireTarget } from '../src/db-cloud-verbs.ts'
import { PERMISSION, WORKER_NAME } from '../src/db-verbs.ts'

const TOKEN = 'cf-token-that-must-never-show'
const worker = {
  compatibility_date: '2026-11-01',
  durable_objects: {
    bindings: [
      { name: 'DATABASE', class_name: 'Database' },
      { name: 'CATALOG', class_name: 'Catalog' },
    ],
  },
  migrations: [
    { tag: 'v1', new_sqlite_classes: ['Database', 'Catalog'] },
    { tag: 'v2', new_sqlite_classes: ['Later'] },
  ],
}
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

/** The error `work` fails with; a test fails if it succeeds. */
async function refused(work: Promise<unknown>): Promise<Error> {
  try {
    await work
  } catch (error) {
    return error as Error
  }
  throw new Error('It was not refused')
}

/** A fetch that answers every call with one Cloudflare answer, recording what was asked. */
function answering(status: number, body: unknown) {
  const asked: { url: string; init?: RequestInit }[] = []
  const fetcher = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init })
    return Response.json(body, { status })
  }) as unknown as typeof fetch
  return { asked, fetcher }
}

test('migrations: all of them for a new Worker, those after its tag, none when current', () => {
  expect(pendingMigrations(worker)).toEqual({
    new_tag: 'v2',
    steps: [
      { new_sqlite_classes: ['Database', 'Catalog'] },
      { new_sqlite_classes: ['Later'] },
    ],
  })
  expect(pendingMigrations(worker, 'v1')).toEqual({
    old_tag: 'v1',
    new_tag: 'v2',
    steps: [{ new_sqlite_classes: ['Later'] }],
  })
  expect(pendingMigrations(worker, 'v2')).toBeUndefined()
  expect(() => pendingMigrations(worker, 'v9')).toThrow(CloudflareRefused)
})

test('the upload names the main module, binds both namespaces and sets the key as a secret', async () => {
  const bytes = new Uint8Array([1, 2])
  const form = uploadForm(
    {
      worker,
      modules: [
        {
          name: MAIN_MODULE,
          type: 'application/javascript+module',
          size: 2,
          bytes,
        },
        { name: 'x.wasm', type: 'application/wasm', size: 2, bytes },
      ],
    },
    'the-key',
    'v2',
  )
  const metadata = JSON.parse(await (form.get('metadata') as Blob).text())
  expect(metadata.main_module).toBe(MAIN_MODULE)
  expect(metadata.compatibility_date).toBe(worker.compatibility_date)
  expect(metadata.migrations).toBeUndefined()
  expect(metadata.bindings).toEqual([
    {
      type: 'durable_object_namespace',
      name: 'DATABASE',
      class_name: 'Database',
    },
    {
      type: 'durable_object_namespace',
      name: 'CATALOG',
      class_name: 'Catalog',
    },
    { type: 'secret_text', name: 'HERMITBOX_DB_KEY', text: 'the-key' },
  ])
  expect((form.get('x.wasm') as File).type).toBe('application/wasm')
})

test('a token without the permission is refused by name, and the token never shows', async () => {
  const { asked, fetcher } = answering(StatusCodes.FORBIDDEN, {
    success: false,
    errors: [{ code: 10000, message: 'Authentication error' }],
    result: null,
  })
  const api = cloudflare('acct', TOKEN, fetcher)
  const refusal = await refused(api.upload(new FormData()))
  expect(refusal).toBeInstanceOf(CloudflareRefused)
  expect(refusal.message).toContain(PERMISSION)
  expect(refusal.message).toContain('upload the Worker')
  expect(refusal.message).not.toContain(TOKEN)
  expect(asked[0]?.url).toBe(
    `https://api.cloudflare.com/client/v4/accounts/acct/workers/scripts/${WORKER_NAME}`,
  )
  expect(new Headers(asked[0]?.init?.headers).get('Authorization')).toBe(
    `Bearer ${TOKEN}`,
  )
})

test('a Worker too large for the plan is refused naming the plan it needs', async () => {
  const { fetcher } = answering(StatusCodes.BAD_REQUEST, {
    success: false,
    errors: [{ code: 10027, message: 'too large' }],
    result: null,
  })
  const refusal = await refused(
    cloudflare('acct', TOKEN, fetcher).upload(new FormData()),
  )
  expect(refusal.message).toContain('Workers Paid')
})

test('an account with no workers.dev subdomain is told how to make one', async () => {
  const { fetcher } = answering(StatusCodes.OK, {
    success: true,
    result: { subdomain: '' },
  })
  const refusal = await refused(cloudflare('acct', TOKEN, fetcher).subdomain())
  expect(refusal.message).toContain('no workers.dev subdomain')
})

test('unlink removes the stored token and says what stays in the account', async () => {
  const dir = mkdtempSync(join(realpathSync(homedir()), '.hb-db-cloud-'))
  dirs.push(dir)
  const env = { ...process.env, XDG_CONFIG_HOME: dir }
  const path = linkPath(env)
  rmSync(path, { force: true })
  await Bun.write(
    path,
    JSON.stringify({
      account: 'acct',
      token: TOKEN,
      url: 'https://x',
      key: 'k',
    }),
  )
  expect(readLink(env)?.account).toBe('acct')
  const said: string[] = []
  const error = console.error
  console.error = (line: string) => said.push(line)
  try {
    await unlink([], env)
  } finally {
    console.error = error
  }
  expect(readLink(env)).toBeUndefined()
  expect(said.join('\n')).toContain(
    `Left in account acct: the ${WORKER_NAME} Worker`,
  )
  expect(said.join('\n')).not.toContain(TOKEN)
})

test('the link file is written for its user alone', () => {
  const dir = mkdtempSync(join(realpathSync(homedir()), '.hb-db-cloud-'))
  dirs.push(dir)
  const env = { ...process.env, XDG_CONFIG_HOME: dir }
  writeLink({ account: 'a', token: TOKEN, url: 'https://x', key: 'k' }, env)
  expect(statSync(linkPath(env)).mode & 0o777).toBe(0o600)
})

test('what the verbs print leaves out the wire token', () => {
  expect(
    shown({ name: 'a', created_at: 1, fork_of: null, token: 'secret' }),
  ).toEqual({ name: 'a', created_at: 1, fork_of: null })
})

test('link uploads the Worker, turns on workers.dev, keeps the link for its user and never prints the token', async () => {
  const dir = mkdtempSync(join(realpathSync(homedir()), '.hb-db-cloud-'))
  dirs.push(dir)
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: dir,
    CLOUDFLARE_API_TOKEN: TOKEN,
  }
  const bundle = join(dir, 'worker.bundle')
  const bytes = new TextEncoder().encode('export default {}')
  await Bun.write(
    bundle,
    pack(worker, [
      {
        name: MAIN_MODULE,
        type: 'application/javascript+module',
        size: bytes.length,
        bytes,
      },
    ]),
  )
  const asked: string[] = []
  let uploaded: FormData | undefined
  let health = null as string | null
  // A fresh workers.dev address: 404, then 500, then the Worker itself.
  const serving = [404, 500, 200, 200, 200]
  const cf = (result: unknown) => Response.json({ success: true, result })
  const real = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    asked.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    if (url.hostname === 'api.cloudflare.com') {
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        `Bearer ${TOKEN}`,
      )
      if (url.pathname.endsWith('/tokens/verify'))
        return cf({ status: 'active' })
      if (url.pathname.endsWith('/workers/scripts'))
        return cf([{ id: WORKER_NAME, migration_tag: 'v1' }])
      if (url.pathname.endsWith('/workers/subdomain'))
        return cf({ subdomain: 'someone' })
      if (init?.method === 'PUT') uploaded = init.body as FormData
      return cf({})
    }
    health = new Headers(init?.headers).get('Authorization')
    const status = serving.shift() ?? 200
    return status === 200
      ? Response.json([])
      : new Response('not yet', { status })
  }) as unknown as typeof fetch
  const said: string[] = []
  const error = console.error
  const log = console.log
  console.error = (line: string) => said.push(line)
  console.log = (line: string) => said.push(line)
  try {
    await link(['--account', 'acct'], env, 1, async () => ({
      bytes: new Uint8Array(readFileSync(bundle)),
      from: 'a test',
    }))
  } finally {
    globalThis.fetch = real
    console.error = error
    console.log = log
  }
  const script = `/client/v4/accounts/acct/workers/scripts/${WORKER_NAME}`
  expect(asked).toEqual([
    'GET /client/v4/accounts/acct/tokens/verify',
    'GET /client/v4/accounts/acct/workers/scripts',
    `PUT ${script}`,
    'GET /client/v4/accounts/acct/workers/subdomain',
    `POST ${script}/subdomain`,
    ...Array(5).fill('GET /v1/databases'),
  ])
  expect(serving).toEqual([])
  if (!uploaded) throw new Error('Nothing was uploaded')
  const metadata = JSON.parse(await (uploaded.get('metadata') as Blob).text())
  // v1 is in place, so only v2 is sent.
  expect(metadata.migrations).toEqual({
    old_tag: 'v1',
    new_tag: 'v2',
    steps: [{ new_sqlite_classes: ['Later'] }],
  })
  const kept = readLink(env)
  expect(kept?.url).toBe(`https://${WORKER_NAME}.someone.workers.dev`)
  expect(health).toBe(`Bearer ${kept?.key}`)
  expect(statSync(linkPath(env)).mode & 0o777).toBe(0o600)
  expect(said.join('\n')).toContain('not serving yet (404)')
  expect(said.join('\n')).toContain('not serving yet (500)')
  // "Linked" comes only after the Worker served.
  expect(said.at(-1) ?? '').toStartWith('Linked:')
  expect(said.join('\n')).toContain(PERMISSION)
  expect(said.join('\n')).not.toContain(TOKEN)
  expect(said.join('\n')).not.toContain(kept?.key ?? 'no key')
})

test('a link planted at the link file is never written through, and is not read', () => {
  const dir = mkdtempSync(join(realpathSync(homedir()), '.hb-db-cloud-'))
  dirs.push(dir)
  const env = { ...process.env, XDG_CONFIG_HOME: dir }
  const path = linkPath(env)
  const target = join(dir, 'elsewhere')
  writeFileSync(target, 'untouched\n', { mode: 0o644 })
  mkdirSync(join(dir, 'hermitbox'), { recursive: true, mode: 0o700 })
  symlinkSync(target, path)
  expect(() => readLink(env)).toThrow()
  writeLink({ account: 'a', token: TOKEN, url: 'https://x', key: 'k' }, env)
  expect(readFileSync(target, 'utf8')).toBe('untouched\n')
  expect(lstatSync(path).isSymbolicLink()).toBe(false)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(readLink(env)?.account).toBe('a')
})

test('db bridge --wire takes a wss address, its token from the environment, and a port', () => {
  const env = { HERMITBOX_PG_TOKEN: 'tok' }
  const wire = 'wss://postgres.example.workers.dev/api/wire'
  expect(wireTarget(['--wire', wire], env)).toEqual({
    url: wire,
    token: 'tok',
    port: 0,
  })
  expect(wireTarget(['--wire', wire, '6543'], env).port).toBe(6543)
  // Plain ws:// only to this machine, so the token never crosses a network in the clear.
  expect(wireTarget(['--wire', 'ws://127.0.0.1:8787/api/wire'], env).url).toBe(
    'ws://127.0.0.1:8787/api/wire',
  )
  for (const refused of [
    'ws://postgres.example.workers.dev/api/wire',
    'https://postgres.example.workers.dev/api/wire',
    'not a url',
  ])
    expect(() => wireTarget(['--wire', refused], env)).toThrow(
      'a wss:// address',
    )
  expect(() => wireTarget(['--wire'], env)).toThrow('a wss:// address')
  // The token is never an argument.
  expect(() => wireTarget(['--wire', wire], {})).toThrow('HERMITBOX_PG_TOKEN')
  expect(() => wireTarget(['--wire', wire, 'x'], env)).toThrow('Not a port')
})

test("a bridge on this machine asks for a password made from its database's token", () => {
  const password = hostBridgePassword('token-a')
  expect(password).toMatch(/^[\w-]{43}$/)
  // The same each time the bridge starts, and another database's differs.
  expect(hostBridgePassword('token-a')).toBe(password)
  expect(hostBridgePassword('token-b')).not.toBe(password)
})
