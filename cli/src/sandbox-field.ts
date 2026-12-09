// SPDX-License-Identifier: AGPL-3.0-only
/** Sandbox convenience commands use the same SDK methods as applications. Interactive shell
 * commands retain state through a pipe shell; the terminal command remains a full PTY. */

import { createInterface } from 'node:readline'
import type { Duration, Sandbox } from 'hermitbox'
import { seconds } from '../../sdk/typescript/src/duration.ts'
import { SDK_DEFAULTS } from '../../sdk/typescript/src/generated/defaults.ts'

function option(args: string[], name: string) {
  const at = args.indexOf(name)
  if (at < 0) return undefined
  const value = args[at + 1]
  if (value === undefined) throw new Error(`${name} needs a value`)
  return value
}
/** The verbs `field` answers, after `sandbox.ts`'s own. */
export const FIELD_VERBS = [
  'ps',
  'spawn',
  'kill-all',
  'wait-port',
  'wait-log',
  'wait-exit',
  'wait',
  'shell',
  'exists',
  'find',
  'grep',
  'replace',
  'chmod',
  'sync',
  'git',
  'keep-alive',
  'ttl',
  'idle',
  'metrics',
] as const
/** The flags those verbs read, beyond their positional arguments. */
export const FIELD_FLAGS = {
  spawn: ['--stdin', '--expose', '--http', '--path', '--timeout'],
  'wait-port': ['--http', '--path', '--timeout'],
  'wait-log': ['--timeout'],
  'wait-exit': ['--timeout'],
  wait: ['--timeout'],
  shell: ['--cwd', '--command'],
  grep: ['--paths'],
  replace: ['--paths'],
  metrics: ['--since'],
  git: [
    '--token-env',
    '--remote-url',
    '--path',
    '--branch',
    '--depth',
    '--staged',
    '--create',
    '--author',
    '--limit',
  ],
} as const
/** The subcommands of `sandbox git`. */
export const GIT_VERBS = [
  'clone',
  'status',
  'diff',
  'branch',
  'checkout',
  'add',
  'commit',
  'push',
  'pull',
  'log',
] as const
type FieldFlag = (typeof FIELD_FLAGS)[keyof typeof FIELD_FLAGS][number]
const flag = (args: string[], name: FieldFlag) => option(args, name)
const has = (args: string[], name: FieldFlag) => args.includes(name)
const usage = (line: string) => new Error(`Usage: hermitbox sandbox ${line}`)
function duration(text: string) {
  return /^\d+(?:\.\d+)?$/.test(text)
    ? seconds(Number(text))
    : seconds(text as Duration)
}
export async function field(
  box: Sandbox,
  verb: string,
  args: string[],
): Promise<{ handled: boolean; result?: unknown }> {
  const first = args[0]
  let result: unknown
  // Typed so that every case is in `FIELD_VERBS`; an unknown verb reaches `default`.
  switch (verb as (typeof FIELD_VERBS)[number]) {
    case 'ps':
      result = (await box.processes()).map((process) => process.view)
      break
    case 'kill-all':
      result = await box.killAll()
      break
    case 'spawn': {
      const split = args.indexOf('--')
      const command = split < 0 ? args : args.slice(split + 1)
      // Its own flags come before `--`; without one, every argument is the command's.
      const own = split < 0 ? [] : args.slice(0, split)
      const port = flag(own, '--expose')
      if (port !== undefined && !/^\d+$/.test(port))
        throw usage('spawn <sandbox-id> --expose <port> -- <command...>')
      const started = await box.spawn(command, {
        ...(has(split < 0 ? args : own, '--stdin')
          ? { stdin: new Uint8Array(await Bun.stdin.arrayBuffer()) }
          : {}),
      })
      result =
        port === undefined
          ? started.view
          : {
              ...started.view,
              url: await started.expose(Number(port), {
                mode: has(own, '--http') ? 'http' : 'tcp',
                path: flag(own, '--path'),
                timeout: flag(own, '--timeout')
                  ? duration(flag(own, '--timeout') as string)
                  : SDK_DEFAULTS.runTimeoutSeconds,
              }),
            }
      break
    }
    case 'wait-port':
    case 'wait-log':
    case 'wait-exit': {
      const process = (await box.processes()).find(
        (process) => process.id === first,
      )
      if (!process) throw new Error('No such process')
      const timeout = flag(args, '--timeout')
        ? duration(flag(args, '--timeout') as string)
        : SDK_DEFAULTS.runTimeoutSeconds
      result =
        verb === 'wait-port'
          ? await process.waitForPort(Number(args[1]), {
              mode: has(args, '--http') ? 'http' : 'tcp',
              path: flag(args, '--path'),
              timeout,
            })
          : verb === 'wait-log'
            ? await process.waitForLog(args[1] ?? '', timeout)
            : await process.waitForExit(timeout)
      break
    }
    case 'shell': {
      const shell = await box.shell({ cwd: flag(args, '--cwd') })
      const command = flag(args, '--command')
      const input =
        command === undefined
          ? createInterface({
              input: process.stdin,
              output: process.stdout,
              terminal: process.stdin.isTTY,
            })
          : undefined
      try {
        for await (const line of input ?? [command as string]) {
          const answer = await shell.run(line)
          process.stdout.write(answer.stdout)
          process.stderr.write(answer.stderr)
          process.exitCode = answer.code ?? 1
        }
      } finally {
        input?.close()
        await shell.close()
      }
      break
    }
    case 'exists':
      result = await box.files.exists(first ?? '.')
      break
    case 'find':
      result = await box.files.find(first ?? '**/*')
      break
    case 'grep':
      result = await box.files.grep(first ?? '', {
        paths: (flag(args, '--paths') ?? '.').split(','),
      })
      break
    case 'replace':
      result = await box.files.replace(first ?? '', args[1] ?? '', {
        paths: (flag(args, '--paths') ?? '.').split(','),
      })
      break
    case 'chmod':
      result = await box.files.chmod(
        args[1] ?? '',
        Number.parseInt(first ?? '', 8),
      )
      break
    case 'sync':
      if (!first || !args[1])
        throw usage('sync <sandbox-id> <local-dir> <remote-dir>')
      result = await box.sync(first, args[1])
      break
    case 'keep-alive':
    case 'ttl':
    case 'idle': {
      if (!first) throw usage(`${verb} <sandbox-id> <duration>`)
      result = await (verb === 'keep-alive'
        ? box.keepAlive(duration(first))
        : verb === 'ttl'
          ? box.setTtl(duration(first))
          : box.setIdle(duration(first)))
      break
    }
    case 'metrics':
      result = await box.metrics({ since: flag(args, '--since') })
      break
    case 'wait':
      if (!first)
        throw usage('wait <sandbox-id> <state> [--timeout <duration>]')
      result = await box.waitUntil(
        first as Parameters<Sandbox['waitUntil']>[0],
        flag(args, '--timeout')
          ? duration(flag(args, '--timeout') as string)
          : SDK_DEFAULTS.runTimeoutSeconds,
      )
      break
    case 'git': {
      const command = first
      const value = args[1]
      const tokenEnv = flag(args, '--token-env')
      const token = tokenEnv ? process.env[tokenEnv] : undefined
      if (tokenEnv && !token)
        throw new Error(
          `--token-env names ${tokenEnv}, which is unset or empty`,
        )
      switch (command as (typeof GIT_VERBS)[number]) {
        case 'clone':
          if (!value)
            throw usage(
              'git <sandbox-id> clone <url> [--path <path>] [--branch <branch>] [--depth <depth>] [--token-env <name>]',
            )
          result = await box.git.clone(value, {
            path: flag(args, '--path'),
            branch: flag(args, '--branch'),
            depth: flag(args, '--depth')
              ? Number(flag(args, '--depth'))
              : undefined,
            token,
          })
          break
        case 'status':
          result = await box.git.status()
          break
        case 'diff':
          result = await box.git.diff({ staged: has(args, '--staged') })
          break
        case 'branch':
          result = await box.git.branch(value)
          break
        case 'checkout':
          result = await box.git.checkout(value ?? '', {
            create: has(args, '--create'),
          })
          break
        case 'add':
          result = await box.git.add(args.slice(1))
          break
        case 'commit': {
          const author = flag(args, '--author')
          const parsed = author ? /^(.*?) <([^>]+)>$/.exec(author) : undefined
          if (author && !parsed)
            throw new Error(
              '--author is a name and an address: "Ada Lovelace <ada@example.com>"',
            )
          result = await box.git.commit(value ?? '', {
            author: parsed
              ? { name: parsed[1] as string, email: parsed[2] as string }
              : undefined,
          })
          break
        }
        case 'push':
          result = await box.git.push({
            token,
            remoteUrl: flag(args, '--remote-url'),
          })
          break
        case 'pull':
          result = await box.git.pull()
          break
        case 'log':
          result = await box.git.log({
            limit: flag(args, '--limit')
              ? Number(flag(args, '--limit'))
              : undefined,
          })
          break
        default:
          throw usage(`git <sandbox-id> <${GIT_VERBS.join('|')}>`)
      }
      break
    }
    default:
      return { handled: false }
  }
  return { handled: true, result }
}
