// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `hermitbox db link cloudflare`: puts the hermitbox-db Worker
 * (`integrations/postgres/worker/`) in the user's own Cloudflare account through Cloudflare's
 * API, and keeps what the CLI needs to reach it: the account, the API token, the Worker's
 * workers.dev address and the key the Worker admits (`HERMITBOX_DB_KEY`), in a file only this
 * user can read. `unlink` forgets them and says what stays in the account. `Linked` is the
 * client the `--on cloudflare` verbs use. The token is read from the environment or standard
 * input and never printed, logged or put in an error. Not for local databases (`db.ts`).
 */
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { DB_WORKER_ASSET } from '../../control/src/server-release.ts'
import {
  type BundleWorker,
  unpack,
} from '../../integrations/postgres/src/bundle.ts'
import { writePrivateFile } from './client-config.ts'
import { PERMISSION, WORKER_NAME } from './db-verbs.ts'
import { userPaths } from './up-paths.ts'

const API = 'https://api.cloudflare.com/client/v4'
/** Cloudflare's error code for a request the token may not make. */
const CF_AUTHENTICATION_ERROR = 10000
/** Cloudflare's error code for a Worker over the plan's size limit. */
const CF_SCRIPT_TOO_LARGE = 10027
/** How long link waits for a new Worker to answer at its workers.dev address. */
const READY_WAIT_MS = 60 * SECOND_MS
const READY_POLL_MS = 2 * SECOND_MS
/**
 * Answers in a row that make a new Worker ready: a fresh workers.dev address answers 404, then
 * 500, from some of Cloudflare's machines for several seconds after one has answered 200.
 */
const READY_IN_A_ROW = 3
/** Bytes of randomness in the key the Worker admits. */
const KEY_BYTES = 32

export type Link = { account: string; token: string; url: string; key: string }

export function linkPath(env = process.env) {
  return join(userPaths(env).config, 'db-cloudflare.json')
}

/** The stored link, read without following a link planted at its name. */
export function readLink(env = process.env): Link | undefined {
  const path = linkPath(env)
  if (!existsSync(path)) return undefined
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return JSON.parse(readFileSync(fd, 'utf8')) as Link
  } finally {
    closeSync(fd)
  }
}

export function writeLink(link: Link, env = process.env) {
  writePrivateFile(
    linkPath(env),
    `${JSON.stringify(link, null, 2)}\n`,
    'The Cloudflare link',
  )
}

type CfAnswer<T> = {
  success: boolean
  errors?: { code: number; message: string }[]
  result: T
}

/** A refusal from Cloudflare, in words that name what to do; never the token. */
export class CloudflareRefused extends Error {}

/** Cloudflare's API with one token, refusing in words that name the missing permission. */
export function cloudflare(account: string, token: string, fetcher = fetch) {
  async function call<T>(what: string, path: string, init: RequestInit = {}) {
    const response = await fetcher(`${API}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    })
    const answer = (await response.json().catch(() => undefined)) as
      | CfAnswer<T>
      | undefined
    if (response.ok && answer?.success) return answer.result
    const codes = new Set(answer?.errors?.map((error) => error.code))
    if (
      response.status === StatusCodes.FORBIDDEN ||
      codes.has(CF_AUTHENTICATION_ERROR)
    )
      throw new CloudflareRefused(
        `Cloudflare refused to ${what}: the token lacks ${PERMISSION} on account ${account}. Make a token with that permission on that account and link again.`,
      )
    if (codes.has(CF_SCRIPT_TOO_LARGE))
      throw new CloudflareRefused(
        `Cloudflare refused to ${what}: the Worker is larger than this account's plan takes. It needs the Workers Paid plan, whose Workers may be larger.`,
      )
    const said = answer?.errors?.map((error) => error.message).join('; ')
    throw new CloudflareRefused(
      `Cloudflare refused to ${what} (${response.status}${said ? `: ${said}` : ''})`,
    )
  }
  return {
    /** Whether the token is active, as an account token or as a user token. */
    async verify() {
      const as = [`/accounts/${account}/tokens/verify`, '/user/tokens/verify']
      for (const path of as) {
        const result = await call<{ status: string }>(
          'check the token',
          path,
        ).catch(() => undefined)
        if (result) return result.status === 'active'
      }
      return false
    },
    async migrationTag() {
      const scripts = await call<{ id: string; migration_tag?: string }[]>(
        'list the Workers',
        `/accounts/${account}/workers/scripts`,
      )
      return scripts.find((script) => script.id === WORKER_NAME)?.migration_tag
    },
    upload(form: FormData) {
      return call('upload the Worker', script(account), {
        method: 'PUT',
        body: form,
      })
    },
    async subdomain() {
      const result = await call<{ subdomain?: string }>(
        "read the account's workers.dev subdomain",
        `/accounts/${account}/workers/subdomain`,
      ).catch((error) => {
        if (error.message.includes(PERMISSION)) throw error
        return { subdomain: undefined }
      })
      if (!result.subdomain)
        throw new CloudflareRefused(
          `Account ${account} has no workers.dev subdomain yet. Open Workers & Pages in Cloudflare's dashboard once to choose one, then link again.`,
        )
      return result.subdomain
    },
    enableWorkersDev() {
      return call(
        "turn on the Worker's workers.dev address",
        `${script(account)}/subdomain`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true, previews_enabled: false }),
        },
      )
    },
    remove() {
      return call('delete the Worker', `${script(account)}?force=true`, {
        method: 'DELETE',
      })
    },
  }
}

const script = (account: string) =>
  `/accounts/${account}/workers/scripts/${WORKER_NAME}`

/** The migrations after `tag`, in the step form Cloudflare's upload takes. */
export function pendingMigrations(worker: BundleWorker, tag?: string) {
  const at = tag
    ? worker.migrations.findIndex((migration) => migration.tag === tag)
    : -1
  if (tag && at < 0)
    throw new CloudflareRefused(
      `The ${WORKER_NAME} Worker in this account has migration ${tag}, which this hermitbox does not know; it may be newer. Upgrade hermitbox, or delete that Worker.`,
    )
  const steps = worker.migrations.slice(at + 1)
  const last = steps.at(-1)
  if (!last) return undefined
  return {
    ...(tag ? { old_tag: tag } : {}),
    new_tag: last.tag,
    steps: steps.map(({ tag: _tag, ...step }) => step),
  }
}

/** The upload's form: the metadata, then every module with its content type. */
export function uploadForm(
  bundle: ReturnType<typeof unpack>,
  key: string,
  tag?: string,
) {
  const migrations = pendingMigrations(bundle.worker, tag)
  const metadata = {
    main_module: bundle.modules[0]?.name,
    compatibility_date: bundle.worker.compatibility_date,
    bindings: [
      ...bundle.worker.durable_objects.bindings.map((binding) => ({
        type: 'durable_object_namespace',
        ...binding,
      })),
      { type: 'secret_text', name: 'HERMITBOX_DB_KEY', text: key },
    ],
    ...(migrations ? { migrations } : {}),
  }
  const form = new FormData()
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
  )
  for (const module of bundle.modules)
    form.append(
      module.name,
      new File([module.bytes.slice()], module.name, { type: module.type }),
    )
  return form
}

/** Where the Worker to upload came from, said when link says what it uploaded. */
export type WorkerBundle = { bytes: Uint8Array; from: string }

/**
 * The Worker `link` uploads. A released hermitbox takes it from its own release, authenticated by
 * the release keys compiled into it (`releaseClientFile`), and refuses it when that check fails.
 * Run from a source tree, it takes the bundle `bun run --cwd integrations/postgres bundle` built
 * there, which is the developer's own code and says so.
 */
export async function workerBundle(): Promise<WorkerBundle> {
  if (Bun.main.startsWith('/$bunfs/')) {
    const { releaseClientFile } = await import('./up-assets.ts')
    return {
      bytes: await releaseClientFile(DB_WORKER_ASSET),
      from: `release ${HERMITBOX_VERSION}, its signature checked`,
    }
  }
  const built = join(
    import.meta.dir,
    '../../integrations/postgres/generated/hermitbox-db.bundle',
  )
  if (!existsSync(built))
    throw new Error(
      `No ${WORKER_NAME} Worker bundle at ${built}. Build it with \`bun run --cwd integrations/postgres bundle\`.`,
    )
  return {
    bytes: new Uint8Array(await Bun.file(built).arrayBuffer()),
    from: 'this source tree, unsigned: you built it',
  }
}

/** The token, from CLOUDFLARE_API_TOKEN or standard input; never echoed. */
async function readToken(env = process.env) {
  const fromEnv = env.CLOUDFLARE_API_TOKEN?.trim()
  if (fromEnv) return fromEnv
  if (process.stdin.isTTY)
    throw new Error(
      `Give the token in CLOUDFLARE_API_TOKEN or on standard input (\`hermitbox db link cloudflare --account <id> < token-file\`). It needs ${PERMISSION}, on that account only.`,
    )
  const token = (await Bun.stdin.text()).trim()
  if (!token) throw new Error('Standard input held no token')
  return token
}

function option(args: string[], name: string) {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}

export async function link(
  args: string[],
  env = process.env,
  pollMs = READY_POLL_MS,
  load: () => Promise<WorkerBundle> = workerBundle,
) {
  const account = option(args, '--account') ?? env.CLOUDFLARE_ACCOUNT_ID
  if (!account)
    throw new Error(
      `Usage: hermitbox db link cloudflare --account <account-id>\nThe token, with ${PERMISSION}, comes from CLOUDFLARE_API_TOKEN or standard input.`,
    )
  // Checked before the token is read or anything reaches Cloudflare.
  const worker = await load()
  const bundle = unpack(worker.bytes)
  const token = await readToken(env)
  const api = cloudflare(account, token)
  if (!(await api.verify()))
    throw new CloudflareRefused(
      `Cloudflare says this token is not active. Make one with ${PERMISSION} on account ${account}.`,
    )
  const key = Buffer.from(
    crypto.getRandomValues(new Uint8Array(KEY_BYTES)),
  ).toString('base64url')
  const tag = await api.migrationTag()
  await api.upload(uploadForm(bundle, key, tag))
  const subdomain = await api.subdomain()
  await api.enableWorkersDev()
  const url = `https://${WORKER_NAME}.${subdomain}.workers.dev`
  writeLink({ account, token, url, key }, env)
  console.error(
    `Uploaded the ${WORKER_NAME} Worker (from ${worker.from}); waiting for ${url} to serve it (up to ${READY_WAIT_MS / SECOND_MS} seconds)`,
  )
  await ready(url, key, pollMs)
  console.error(
    `Linked: the ${WORKER_NAME} Worker is at ${url}, in account ${account}. hermitbox kept the token (${PERMISSION}) and the Worker's key in ${linkPath(env)}, readable by you alone. Make databases there with \`hermitbox db create <name> --on cloudflare\`.`,
  )
}

/**
 * Waits until the new Worker serves its own API, Durable Objects included: `READY_IN_A_ROW`
 * authenticated lists of its databases in a row, each a JSON answer from the Worker itself.
 */
async function ready(url: string, key: string, pollMs: number) {
  const until = Date.now() + READY_WAIT_MS
  let inARow = 0
  let last = 'no answer'
  while (Date.now() < until) {
    const answer = await fetch(`${url}/v1/databases`, {
      headers: { Authorization: `Bearer ${key}` },
    }).catch(() => undefined)
    const listed =
      answer?.ok && Array.isArray(await answer.json().catch(() => undefined))
    if (listed) {
      inARow += 1
      if (inARow >= READY_IN_A_ROW) return
    } else {
      inARow = 0
      last = answer ? String(answer.status) : 'no answer'
      console.error(`  not serving yet (${last})`)
    }
    await Bun.sleep(pollMs)
  }
  throw new Error(
    `${url} did not serve the Worker within ${READY_WAIT_MS / SECOND_MS} seconds (last: ${last}). The link is kept: try \`hermitbox db ls --on cloudflare\` in a minute.`,
  )
}

export async function unlink(args: string[], env = process.env) {
  const linked = readLink(env)
  if (!linked) {
    console.error('Nothing is linked: hermitbox holds no Cloudflare token.')
    return
  }
  if (args.includes('--delete-worker')) {
    await cloudflare(linked.account, linked.token).remove()
    rmSync(linkPath(env), { force: true })
    console.error(
      `Deleted the ${WORKER_NAME} Worker, its Durable Objects and every database in it from account ${linked.account}, and removed the stored token. The token itself still exists in Cloudflare: revoke it there if nothing else uses it.`,
    )
    return
  }
  rmSync(linkPath(env), { force: true })
  console.error(
    `Removed the stored token and key. Left in account ${linked.account}: the ${WORKER_NAME} Worker at ${linked.url}, its Durable Objects and every database's data, which nobody can manage without the key. To remove them, delete the ${WORKER_NAME} Worker in Cloudflare's dashboard (or run \`hermitbox db unlink cloudflare --delete-worker\` while linked). The token itself still exists in Cloudflare: revoke it there if nothing else uses it.`,
  )
}

/** The linked Worker's `/v1` API, which the `--on cloudflare` verbs use. */
export function linked(env = process.env) {
  const link = readLink(env)
  if (!link)
    throw new Error(
      'No Cloudflare account is linked. Link one with `hermitbox db link cloudflare --account <id>`.',
    )
  async function ask<T>(method: string, path: string, body?: unknown) {
    const response = await fetch(`${link?.url}/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${link?.key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const value = (await response.json().catch(() => ({}))) as T & {
      error?: string
    }
    if (!response.ok)
      throw new Error(
        value.error ?? `${WORKER_NAME} ${path}: ${response.status}`,
      )
    return value
  }
  return { link, ask, wire: `${link.url.replace(/^https:/, 'wss:')}/wire` }
}
