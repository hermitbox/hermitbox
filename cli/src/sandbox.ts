// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Sandbox and one-shot run commands use only the public SDK and caller-provided credentials. */

import { readFileSync, writeFileSync } from 'node:fs'
import type { BrowserEngine, Duration } from 'hermitbox'
import { Hermitbox, type MakeRequest } from 'hermitbox'
import { seconds } from '../../sdk/typescript/src/duration.ts'
import { SDK_DEFAULTS } from '../../sdk/typescript/src/generated/defaults.ts'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'
import { Transport } from '../../sdk/typescript/src/transport.ts'
import { paint, styleFor } from './brand.ts'
import { readClientConfig } from './client-config.ts'
import type { Resolved, Spec } from './db-spec.ts'
import { diagnosticFetch } from './http-diagnostics.ts'
import { quietProgress, stepDuration, streamProgress } from './progress.ts'
import { copy, terminal } from './sandbox-data.ts'
import { type FIELD_VERBS, field } from './sandbox-field.ts'

export function publicCredentials() {
  const saved = process.env.HERMITBOX_API_KEY ? undefined : readClientConfig()
  const baseUrl =
    process.env.HERMITBOX_API_URL ?? saved?.url ?? 'http://127.0.0.1:8082'
  const apiKey =
    process.env.HERMITBOX_API_KEY ??
    (saved?.url === baseUrl ? saved.key : undefined)
  if (!apiKey)
    throw new Error(
      'Run hermitbox up or set HERMITBOX_API_URL and HERMITBOX_API_KEY',
    )
  return { url: baseUrl, key: apiKey }
}
export function publicClient(credentials = publicCredentials()) {
  return new Hermitbox({
    ...credentials,
    ...(process.env.HERMITBOX_HTTP_DIAGNOSTICS === '1'
      ? {
          fetch: diagnosticFetch((event) =>
            console.error(JSON.stringify(event)),
          ),
        }
      : {}),
  })
}
export function publicTransport() {
  return new Transport(publicCredentials())
}
export function option(args: string[], name: string) {
  const at = args.indexOf(name)
  if (at < 0) return undefined
  const value = args[at + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`)
  return value
}
/** A reader for one command's own flags. A flag outside the list is a type error, so the list,
 * which `test/help.test.ts` checks against that command's help, names every flag it reads. */
export function flags<const T extends readonly string[]>(
  _accepted: T,
  read: (args: string[], name: string) => string | undefined = option,
) {
  return {
    value: (args: string[], name: T[number]) => read(args, name),
    has: (args: string[], name: T[number]) => args.includes(name),
  }
}
/** The flags of a sandbox's create request, which `sandbox create` and `run` both take. */
export const REQUEST_FLAGS = [
  '--spec',
  '--from-snapshot',
  '--image',
  '--isolation',
  '--name',
  '--labels',
  '--metadata',
  '--env',
  '--workdir',
  '--user',
  '--ttl',
  '--idle',
  '--auto-delete',
  '--units',
  '--network',
  '--spare-ports',
  '--egress',
  '--package',
  '--stopped',
] as const
/** The verbs `sandbox` answers itself; `sandbox-field.ts` answers `FIELD_VERBS`. `ssh-proxy` is
 * OpenSSH's, never a person's. */
export const SANDBOX_VERBS = [
  'create',
  'ls',
  'get',
  'exec',
  'python',
  'ssh',
  'terminal',
  'browser',
  'screenshot',
  'cp',
  'logs',
  'events',
  'top',
  'why',
  'start',
  'stop',
  'sleep',
  'wake',
  'rest',
  'snapshot',
  'fork',
  'expose',
  'unexpose',
  'endpoints',
  'network',
  'mcp-url',
  'rm',
] as const
export const SANDBOX_INTERNAL_VERBS = ['ssh-proxy'] as const
/** The `FIELD_VERBS` that read the record or the data directory, which a sleeping sandbox
 * answers as it is. The others run in its agent, so they wake it first, as `exec` does. */
const SLEEP_SAFE: readonly string[] = [
  'exists',
  'keep-alive',
  'ttl',
  'idle',
  'metrics',
  'wait',
] satisfies (typeof FIELD_VERBS)[number][]
/** The flags each of `SANDBOX_VERBS` reads, beyond its positional arguments. */
export const SANDBOX_FLAGS = {
  create: [...REQUEST_FLAGS, '--idempotency-key'],
  ls: ['--name', '--state', '--labels'],
  fork: ['--idempotency-key'],
  exec: ['--timeout', '--idempotency-key', '--stdin'],
  logs: ['--follow', '--since', '--tail'],
  events: ['--since', '--follow'],
  top: ['--since', '--once'],
  browser: ['--engine'],
} as const
/** The flags `run` reads before its `--`. */
export const RUN_FLAGS = [
  ...REQUEST_FLAGS,
  '--timeout',
  '--stdin',
  '--snapshot',
  '--snapshot-output',
] as const
const request = flags(REQUEST_FLAGS)
const sandboxFlag = flags(Object.values(SANDBOX_FLAGS).flat())
const runFlag = flags(RUN_FLAGS)
type SandboxVerb =
  | (typeof SANDBOX_VERBS)[number]
  | (typeof SANDBOX_INTERNAL_VERBS)[number]
  | (typeof FIELD_VERBS)[number]
const duration = (value: string) =>
  seconds(/^\d+(?:\.\d+)?$/.test(value) ? Number(value) : (value as Duration))
/** The request to send, and with `--spec`, what to do in the sandbox once it is made. */
async function makeRequest(args: string[]): Promise<Resolved> {
  const spec = request.value(args, '--spec')
  if (!spec) return { request: await plainRequest(args) }
  const { resolveSpec } = await import('./db-spec.ts')
  const { localDatabase } = await import('./db.ts')
  return resolveSpec(
    JSON.parse(readFileSync(spec, 'utf8')) as Spec,
    localDatabase,
    async (name) => (await import('./db-cloud-verbs.ts')).cloudDatabase(name),
    // Only a key the caller named makes a retry: then the bridge's password is derived from it.
    sandboxFlag.value(args, '--idempotency-key'),
  )
}

/** Makes the sandbox and does what its spec asked once it exists; a sandbox whose spec could
 * not be met is deleted, and the refusal says so. With an idempotency key the caller named, this
 * create may be a retry that answered with a sandbox made earlier, so it is left as it is. */
async function made(
  client: Hermitbox,
  resolved: Resolved,
  options: Partial<Parameters<Hermitbox['sandbox']>[0] & object>,
  /** Whether the caller named the idempotency key, rather than one made for this call. */
  named = false,
) {
  const box = await client.sandbox({ ...resolved.request, ...options })
  if (!resolved.after) return box
  try {
    await resolved.after(box)
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error)
    if (named)
      throw new Error(
        `${problem} Left sandbox ${box.id} as it is, since a create with --idempotency-key may have answered with one made earlier; hermitbox sandbox rm ${box.id} deletes it.`,
      )
    let deleted = true
    await box.delete().catch((error) => {
      deleted = false
      console.error(
        'Rollback delete failed:',
        error instanceof Error ? error.message : 'error',
      )
    })
    throw new Error(
      deleted
        ? `${problem} Deleted sandbox ${box.id}, which could not have its database.`
        : `${problem} Could not delete sandbox ${box.id}, which failed database setup; hermitbox sandbox rm ${box.id} deletes it.`,
    )
  }
  return box
}

async function plainRequest(args: string[]): Promise<MakeRequest> {
  const snapshot = request.value(args, '--from-snapshot')
  if (snapshot) return { snapshot }
  const image = request.value(args, '--image')
  const ttl = request.value(args, '--ttl'),
    idle = request.value(args, '--idle')
  const units = request.value(args, '--units')
  const network = request.value(args, '--network'),
    spares = request.value(args, '--spare-ports')
  if (network && network !== 'internet' && network !== 'none')
    throw new Error('--network is internet or none')
  const packages = args.flatMap((value, index) =>
    value === '--package'
      ? [request.value(args.slice(index), '--package') as string]
      : [],
  )
  return {
    ...(request.value(args, '--name')
      ? { name: request.value(args, '--name') }
      : {}),
    ...(request.value(args, '--workdir')
      ? { workdir: request.value(args, '--workdir') }
      : {}),
    ...(request.value(args, '--user')
      ? { user: request.value(args, '--user') }
      : {}),
    ...(request.has(args, '--auto-delete') ? { autoDelete: true } : {}),
    ...(request.value(args, '--env')
      ? { env: JSON.parse(request.value(args, '--env') as string) }
      : {}),
    ...(request.value(args, '--labels')
      ? { labels: JSON.parse(request.value(args, '--labels') as string) }
      : {}),
    ...(request.value(args, '--metadata')
      ? { metadata: JSON.parse(request.value(args, '--metadata') as string) }
      : {}),
    ...(request.value(args, '--egress')
      ? { egress: JSON.parse(request.value(args, '--egress') as string) }
      : {}),
    ...(packages.length ? { packages } : {}),
    ...(image ? { image } : {}),
    ...(request.value(args, '--isolation')
      ? {
          isolation: request.value(
            args,
            '--isolation',
          ) as MakeRequest['isolation'],
        }
      : {}),
    ...(network === 'internet' || network === 'none' ? { network } : {}),
    ...(spares ? { sparePorts: Number(spares) } : {}),
    ...(units ? { units: Number(units) } : {}),
    entrypoint: [...SDK_DEFAULTS.entrypoint],
    ...(ttl ? { ttl: duration(ttl) } : {}),
    ...(idle ? { idle: duration(idle) } : {}),
    start: !request.has(args, '--stopped'),
  }
}
export async function execCommand(
  client: Hermitbox,
  id: string,
  command: string[],
  options: { timeout?: number; key?: string; stdin?: Uint8Array } = {},
) {
  const box = await client.sandbox(id)
  {
    const run = box.stream(command, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      idempotencyKey: options.key,
      stdin: options.stdin,
    })
    for await (const chunk of run) {
      const destination =
        chunk.stream === 'stdout' ? process.stdout : process.stderr
      if (!destination.write(chunk.data))
        await new Promise<void>((resolve) => destination.once('drain', resolve))
    }
    return (await run.result()).code ?? 1
  }
}
/** What `sandbox` is handed by its caller: `main.ts` gives what turns the host's container tier
 * on, so that this module imports nothing of `doctor.ts`'s (that would close an import cycle). */
export type SandboxHelpers = {
  containerAction?: (apiUrl: string) => Promise<string | undefined>
}

export async function sandbox(
  args: string[],
  helpers: SandboxHelpers = {},
): Promise<unknown> {
  const client = publicClient()
  const [given = 'ls', id, ...rest] = args
  // Typed so that every verb compared below is in a verb list; an unknown one reaches the end.
  const verb = given as SandboxVerb
  if (verb === 'ssh-proxy') {
    if (!id || !rest[0])
      throw new Error('SSH proxy needs sandbox and lease identities')
    return (await import('./ssh-proxy.ts')).sshProxy(client, id, rest[0])
  }
  if (verb === 'ssh') {
    if (!id)
      throw new Error(
        'Usage: hermitbox sandbox ssh <sandbox-id> [<command...>]',
      )
    return (await import('./sandbox-ssh.ts')).ssh(client, id, rest)
  }
  if (verb === 'python')
    return (await import('./sandbox-kernel.ts')).python(client, args.slice(1))
  if (verb === 'screenshot') {
    await (await import('./sandbox-screenshot.ts')).screenshot(
      client,
      args.slice(1),
      process.stdout,
      (line) => console.error(line),
      async () => helpers.containerAction?.(publicCredentials().url),
    )
    return
  }
  if (verb === 'create')
    return made(
      client,
      await makeRequest(args),
      {
        idempotencyKey:
          sandboxFlag.value(args, '--idempotency-key') ?? crypto.randomUUID(),
      },
      sandboxFlag.value(args, '--idempotency-key') !== undefined,
    )
  if (verb === 'ls')
    return (
      await client.sandboxes({
        name: sandboxFlag.value(args, '--name'),
        state: sandboxFlag.value(args, '--state') as Parameters<
          Hermitbox['sandboxes']
        >[0] extends infer T
          ? T extends { state?: infer S }
            ? S
            : never
          : never,
        labels: sandboxFlag.value(args, '--labels')
          ? JSON.parse(sandboxFlag.value(args, '--labels') as string)
          : undefined,
      })
    ).map((box) => box.toJSON())
  if (verb === 'cp') {
    if (!id || !rest[0])
      throw new Error(
        'Usage: hermitbox sandbox cp <source> <destination> (one is <sandbox-id>:<path>)',
      )
    await copy(client, id, rest[0])
    return
  }
  if (verb === 'terminal' && !id) {
    // Without an ID, as `python`: a new sandbox, from the project's defaults.
    // It is kept, and its ID printed first, so the terminal can be opened again.
    const box = await client.sandbox()
    console.error(newTerminalLine(box.id))
    await terminal(box)
    return
  }
  if (!id) throw new Error(`Usage: hermitbox sandbox ${verb} <sandbox-id>`)
  if (verb === 'get') return client.sandbox(id, { wake: false })
  if (verb === 'mcp-url') {
    console.log(await (await client.sandbox(id)).mcpUrl())
    return
  }
  if (verb === 'terminal') {
    await terminal(await client.sandbox(id))
    return
  }
  if (verb === 'browser') {
    const engine = sandboxFlag.value(args, '--engine')
    const engines: readonly string[] = TOOL_DEFAULTS.browserEngines
    if (engine !== undefined && !engines.includes(engine))
      throw new Error(`--engine is one of ${engines.join(', ')}`)
    return (await client.sandbox(id)).browser(
      engine ? { engine: engine as BrowserEngine } : {},
    )
  }
  if (verb === 'expose') {
    if (!rest[0])
      throw new Error('Usage: hermitbox sandbox expose <sandbox-id> <port>')
    return (await client.sandbox(id)).expose(Number(rest[0]))
  }
  if (verb === 'unexpose') {
    await (await client.sandbox(id)).unexpose(Number(rest[0]))
    return
  }
  if (verb === 'network') {
    const mode = rest[0]
    if (mode !== 'internet' && mode !== 'none')
      throw new Error(
        'Usage: hermitbox sandbox network <sandbox-id> <internet|none>',
      )
    return (await client.sandbox(id, { wake: false })).network(mode)
  }
  // A sandbox already gone answers existed: false, so a second rm succeeds as well.
  if (verb === 'rm')
    return publicTransport().request<{ existed: boolean }>(
      `/v1/sandboxes/${encodeURIComponent(id)}`,
      'DELETE',
    )
  if (verb === 'snapshot')
    return (await client.sandbox(id, { wake: false })).snapshot()
  if (verb === 'fork')
    return client.sandbox({
      snapshot: id,
      idempotencyKey:
        sandboxFlag.value(args, '--idempotency-key') ?? crypto.randomUUID(),
    })
  if (verb === 'endpoints')
    return (await client.sandbox(id, { wake: false })).endpoints()
  if (verb === 'why') return (await client.sandbox(id, { wake: false })).why()
  if (verb === 'top') {
    const box = await client.sandbox(id, { wake: false })
    for await (const point of box.top({
      since: sandboxFlag.value(rest, '--since'),
      follow: !sandboxFlag.has(rest, '--once'),
    }))
      console.log(JSON.stringify(point))
    return
  }
  if (verb === 'events') {
    for await (const event of (
      await client.sandbox(id, { wake: false })
    ).events({
      since: sandboxFlag.value(rest, '--since'),
      follow: sandboxFlag.has(rest, '--follow'),
    }))
      console.log(JSON.stringify(event))
    return
  }
  if (
    verb === 'start' ||
    verb === 'stop' ||
    verb === 'sleep' ||
    verb === 'wake' ||
    verb === 'rest'
  )
    return (await client.sandbox(id, { wake: false }))[verb]()
  if (verb === 'exec') {
    const split = rest.indexOf('--')
    const options = split < 0 ? [] : rest.slice(0, split)
    const timeout = sandboxFlag.value(options, '--timeout'),
      key = sandboxFlag.value(options, '--idempotency-key')
    process.exitCode = await execCommand(
      client,
      id,
      split < 0 ? rest : rest.slice(split + 1),
      {
        ...(timeout ? { timeout: duration(timeout) } : {}),
        ...(key ? { key } : {}),
        ...(sandboxFlag.has(options, '--stdin')
          ? { stdin: new Uint8Array(await Bun.stdin.arrayBuffer()) }
          : {}),
      },
    )
    return
  }
  if (verb === 'logs') {
    for await (const line of (await client.sandbox(id, { wake: false })).logs({
      follow: sandboxFlag.has(rest, '--follow'),
      since: sandboxFlag.value(rest, '--since'),
      ...(sandboxFlag.value(rest, '--tail')
        ? { tail: Number(sandboxFlag.value(rest, '--tail')) }
        : {}),
    }))
      console.log(JSON.stringify(line))
    return
  }
  const extra = await field(
    await client.sandbox(id, { wake: !SLEEP_SAFE.includes(verb) }),
    verb,
    rest,
  )
  if (extra.handled) return extra.result
  throw new Error(
    `Unknown sandbox command: ${verb}. Run 'hermitbox sandbox --help' for the verbs.`,
  )
}
export async function run(args: string[]) {
  const split = args.indexOf('--')
  if (split < 0 || split === args.length - 1)
    throw new Error('Usage: hermitbox run [options] -- <command...>')
  const client = publicClient()
  // Scripts read the command's own output and nothing else, so the step shows on a terminal only.
  const starting = (
    styleFor(process.stderr).live ? streamProgress() : quietProgress
  ).step('Starting a sandbox', 'Started a sandbox')
  const resolved = await makeRequest(args.slice(0, split))
  const box = await made(client, resolved, {
    idempotencyKey: crypto.randomUUID(),
    entrypoint: [...SDK_DEFAULTS.entrypoint],
  })
  starting.done(box.id)
  const started = performance.now()
  try {
    const timeout = runFlag.value(args.slice(0, split), '--timeout')
    const code = await execCommand(client, box.id, args.slice(split + 1), {
      ...(timeout ? { timeout: duration(timeout) } : {}),
      ...(runFlag.has(args.slice(0, split), '--stdin')
        ? { stdin: new Uint8Array(await Bun.stdin.arrayBuffer()) }
        : {}),
    })
    if (runFlag.has(args.slice(0, split), '--snapshot')) {
      const snapshot = await box.snapshot()
      const retained = await snapshot.fork({ start: false })
      await retained.rest()
      const kept = (await retained.snapshots())[0]
      console.error(
        JSON.stringify({ snapshot: kept?.id, sandbox: retained.id }),
      )
      const output = runFlag.value(args.slice(0, split), '--snapshot-output')
      if (output && kept) writeFileSync(output, `${kept.id}\n`, { mode: 0o600 })
    }
    process.exitCode = code
    runFooter(code, performance.now() - started)
  } finally {
    await box.delete()
  }
}
/** After the command's own output, on a terminal: how it exited and how long it took. */
function runFooter(code: number, ms: number) {
  const style = styleFor(process.stderr)
  if (!style.live) return
  const [mark, tone] =
    code === 0 ? ['✓', 'ok' as const] : ['✗', 'error' as const]
  process.stderr.write(
    `  ${paint(style, tone, `${mark} exit ${code}`)}${paint(style, 'muted', `  ${stepDuration(ms)}`)}\n`,
  )
}

/** What `sandbox terminal` with no ID says before it opens: the new sandbox and how to come back. */
export function newTerminalLine(id: string) {
  return `Made sandbox ${id}. Open its terminal again with: hermitbox sandbox terminal ${id}`
}
