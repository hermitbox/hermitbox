// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The verbs and flags each command's parser takes, from the parsers' own lists, so `main.ts`
 * refuses a flag none of them reads before the command runs, and help can be checked to name each.
 * Each command's module is loaded only when that command runs. It is not where a flag's value is
 * read or checked: each command's own parser does that.
 */

/** The verbs of `sandbox` whose arguments after the sandbox's ID are a command for it, which only
 * a `--` separates from their own flags. */
const COMMAND_VERBS: readonly string[] = ['exec', 'spawn', 'ssh']
/** How many arguments, the sandbox's ID or a copy's source first, each `sandbox` verb reads by
 * position before its flags (`sandbox-field.ts` and `sandbox.ts`), which may be any text: a
 * pattern, a replacement, a path or a commit message. */
const POSITIONAL: Readonly<Record<string, number>> = {
  cp: 2,
  'wait-port': 3,
  'wait-log': 3,
  'wait-exit': 2,
  wait: 2,
  exists: 2,
  find: 2,
  grep: 2,
  replace: 3,
  chmod: 3,
  sync: 3,
  'keep-alive': 2,
  ttl: 2,
  idle: 2,
}

/** How many arguments, the subcommand first, each `sandbox git` subcommand reads by position
 * (`sandbox-field.ts`): a URL, a branch or a message, and for `add` every path that follows. */
const GIT_POSITIONAL: Readonly<Record<string, number>> = {
  clone: 2,
  branch: 2,
  checkout: 2,
  commit: 2,
  add: Number.POSITIVE_INFINITY,
}

/** What `verb` reads by position after `sandbox`: the sandbox's ID and, for `git`, its subcommand
 * and that subcommand's own. */
function positionalOf(verb: string, args: readonly string[]): number {
  if (verb !== 'git') return POSITIONAL[verb] ?? 0
  return 1 + (GIT_POSITIONAL[args[2] ?? ''] ?? 1)
}

const each = (table: Record<string, readonly string[]>) =>
  Object.values(table).flat()

/** Every verb and flag `command`'s parser takes, a person's and the installer's, or undefined for
 * a command that isn't one. */
export async function accepted(
  command: string,
): Promise<readonly string[] | undefined> {
  switch (command) {
    case 'run':
      return (await import('./sandbox.ts')).RUN_FLAGS
    case 'sandbox': {
      const sandbox = await import('./sandbox.ts')
      const field = await import('./sandbox-field.ts')
      const kernel = await import('./sandbox-kernel.ts')
      return [
        ...sandbox.SANDBOX_VERBS,
        ...sandbox.SANDBOX_INTERNAL_VERBS,
        ...each(sandbox.SANDBOX_FLAGS),
        ...field.FIELD_VERBS,
        ...each(field.FIELD_FLAGS),
        ...field.GIT_VERBS,
        ...kernel.PYTHON_FLAGS,
      ]
    }
    case 'create':
      return (await import('./create-agent.ts')).CREATE_FLAGS
    // `connect` answers `--env` itself, saying to pass credentials with `create`.
    case 'connect':
      return [...(await import('./create-agent.ts')).CONNECT_FLAGS, '--env']
    case 'fork':
    case 'example':
    case 'examples':
      return []
    case 'template':
    case 'templates': {
      const template = await import('./template.ts')
      const { BUILTIN_TEMPLATES } = await import('./builtin-template.ts')
      const { SANDBOX_AGENT_TEMPLATE } = await import(
        '../../integrations/rivet/src/template.ts'
      )
      return [
        ...template.TEMPLATE_VERBS,
        ...each(template.TEMPLATE_FLAGS),
        ...BUILTIN_TEMPLATES,
        SANDBOX_AGENT_TEMPLATE,
      ]
    }
    case 'mcp':
      return (await import('./mcp.ts')).MCP_FLAGS
    case 'webhook': {
      const webhook = await import('./webhook.ts')
      return [...webhook.WEBHOOK_VERBS, ...webhook.WEBHOOK_FLAGS]
    }
    case 'up': {
      const preset = await import('./up-preset.ts')
      return [
        ...preset.UP_FLAGS,
        ...preset.UP_INTERNAL_FLAGS,
        ...preset.PRESETS,
      ]
    }
    case 'down':
      return (await import('./up-preset.ts')).DOWN_FLAGS
    case 'upgrade':
      return (await import('./up-preset.ts')).UPGRADE_FLAGS
    case 'deploy': {
      const deploy = await import('./deploy-cloudflare.ts')
      return [...deploy.DEPLOY_VERBS, ...deploy.DEPLOY_FLAGS]
    }
    case 'doctor':
      return (await import('./doctor.ts')).DOCTOR_FLAGS
    case 'node': {
      const node = await import('./node.ts')
      return [...node.NODE_VERBS, ...node.NODE_FLAGS, ...node.JOIN_FLAGS]
    }
    case 'key': {
      const key = await import('./key.ts')
      return [...key.KEY_VERBS, ...key.KEY_FLAGS]
    }
    case 'project': {
      const project = await import('./project.ts')
      return [...project.PROJECT_VERBS, ...project.PROJECT_FLAGS]
    }
    case 'db': {
      const db = await import('./db-verbs.ts')
      return [...db.DB_VERBS, ...db.DB_INTERNAL_VERBS, ...db.DB_FLAGS]
    }
    case 'config':
      return (await import('./client-config.ts')).CONFIG_VERBS
    default:
      return undefined
  }
}

/** Refuses a flag `command`'s parser doesn't read, which it would otherwise ignore. What follows a
 * `--`, or a sandbox's ID for a verb that runs a command, is that command's and never looked at,
 * and neither is what a `sandbox` verb reads by position. */
export async function refuseUnknownFlags(command: string, args: string[]) {
  const known = await accepted(command)
  if (!known) return
  const verb = command === 'sandbox' ? (args[0] ?? '') : ''
  const split = args.indexOf('--')
  const end =
    split >= 0 ? split : COMMAND_VERBS.includes(verb) ? 2 : args.length
  const positional = positionalOf(verb, args)
  const unknown = args
    .slice(0, end)
    .find(
      (arg, at) =>
        !(at >= 1 && at <= positional) &&
        arg.startsWith('--') &&
        !known.includes(arg),
    )
  if (unknown)
    throw new Error(
      `Unknown option for hermitbox ${command}: ${unknown}. Run 'hermitbox ${command} --help' for its options.`,
    )
}
