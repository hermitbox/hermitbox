// SPDX-License-Identifier: AGPL-3.0-only
/** Launch coding agents through the ordinary template, sandbox and interactive process APIs. */
import { type Hermitbox, HermitboxError, type Sandbox } from 'hermitbox'
import {
  type AgentTier,
  agentLauncher,
  agentRecipe,
  agents,
  agentTemplate,
} from 'hermitbox/coding-agents'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_S } from '../../control/src/durations.ts'
import { prepareTemplate } from '../../sdk/typescript/src/template.ts'
import { agentSnapshotCache } from './coding-agent-cache.ts'
import { publicClient, publicCredentials } from './sandbox.ts'
import { terminal } from './sandbox-data.ts'

const tierOrder: readonly AgentTier[] = ['vm', 'gvisor', 'container', 'process']
const idle = 15 * MINUTE_S
const label = 'hermitbox.coding-agent'
const attemptLabel = 'hermitbox.coding-agent.attempt'

/** The flags `create` and `connect` read; `fork` takes none. */
export const CREATE_FLAGS = ['--env', '--bin', '--sha256', '--list'] as const
export const CONNECT_FLAGS = ['--process'] as const
type AgentFlag = (typeof CREATE_FLAGS)[number] | (typeof CONNECT_FLAGS)[number]

function sessionOptions(args: string[]) {
  const values: Record<string, string> = Object.create(null)
  let bin: string | undefined, digest: string | undefined
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at] as AgentFlag,
      value = args[at + 1]
    if (!value || value.startsWith('--'))
      throw new Error('An option is missing its argument')
    if (flag === '--bin' && !bin) bin = value
    else if (flag === '--sha256' && !digest) digest = value
    else if (flag === '--env') {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(value) || value.startsWith('HERMITBOX_'))
        throw new Error(
          '--env takes an environment variable name, without its value',
        )
      const secret = process.env[value]
      if (!secret) throw new Error(`--env ${value} is unset or empty`)
      values[value] = secret
    } else
      throw new Error('Use --env <name>, --bin <name> or --sha256 <digest>')
  }
  return { bin, digest, values }
}

// Control keeps a creation refused for room to place it later. This session tries the next tier instead.
async function discardRefused(
  client: Hermitbox,
  attempt: string,
  tier: AgentTier,
) {
  try {
    for (const box of await client.sandboxes({
      labels: { [attemptLabel]: attempt },
    }))
      await box.delete()
  } catch {
    console.error(`Could not remove the sandbox the ${tier} tier refused.`)
  }
}

async function makeAgent(
  client: Hermitbox,
  endpoint: string,
  recipe: ReturnType<typeof agentRecipe>,
  forwarding: boolean,
) {
  const project = (await client.project()).id
  const refusals = []
  if (forwarding)
    console.error(
      'Forwarded credentials require a tier without VM memory snapshots.',
    )
  for (const tier of tierOrder) {
    if (forwarding && tier === 'vm') continue
    const plan = agentTemplate(recipe, tier)
    const cache = agentSnapshotCache(endpoint, project, plan)
    const attempt = crypto.randomUUID()
    const options = {
      isolation: tier,
      idle,
      labels: { [label]: recipe.bin, [attemptLabel]: attempt },
      // A larger size, enforced where the tier can, as the default size is.
      ...(recipe.memoryMb
        ? {
            resources: {
              memoryMb: recipe.memoryMb,
              allowUnenforcedMemory: true,
            },
          }
        : {}),
    }
    try {
      if (cache?.snapshot) {
        try {
          return await client.sandbox({ ...options, snapshot: cache.snapshot })
        } catch (error) {
          if (!(error instanceof HermitboxError) || error.code !== 'not_found')
            throw error
        }
      }
      const box = await client.sandbox({ ...options, image: plan.from })
      try {
        await prepareTemplate(box, plan)
        if (cache?.writable) {
          const snapshot = await box.snapshot().catch((error: unknown) => {
            // A fully prepared sandbox can run even when this tier or project cannot retain a snapshot.
            if (
              error instanceof HermitboxError &&
              [
                'limit_exceeded',
                'unsupported',
                'no_room',
                'insufficient_disk',
              ].includes(error.code)
            )
              return
            throw error
          })
          if (snapshot && !cache.remember(snapshot.id)) await snapshot.delete()
          // Capture can stop and restart the agent even when the node cannot keep the snapshot.
          await box.refresh()
        }
        return box
      } catch (error) {
        await box.delete()
        throw error
      }
    } catch (error) {
      if (!(error instanceof HermitboxError) || error.code !== 'no_room')
        throw error
      await discardRefused(client, attempt, tier)
      refusals.push(`${tier}: ${error.message}`)
    } finally {
      cache?.close()
    }
  }
  throw new Error(`No host can run this agent. ${refusals.join('; ')}`)
}

async function enter(
  box: Sandbox,
  env: Record<string, string>,
  processId?: string,
) {
  if (box.isolation === 'vm' && Object.keys(env).length)
    throw new Error(
      'VM memory snapshots can retain environment values; sign in interactively or use a sandbox without VM memory snapshots',
    )
  if (['stopped', 'sleeping', 'resting'].includes(box.state)) await box.wake()
  const reconnect = `hermitbox connect ${box.id}`
  console.error(
    `Sandbox ${box.id} uses ${box.isolation}. Reconnect with ${reconnect}. Stop with hermitbox sandbox stop ${box.id}.`,
  )
  const previous = processId
    ? (await box.processes()).find((p) => p.id === processId && p.view.running)
    : undefined
  if (processId && !previous)
    throw new Error(
      'That terminal process is no longer running. Reconnect without --process to start the agent.',
    )
  const handle =
    previous ??
    (await box.spawn([agentLauncher], { stdin: true, pty: true, env }))
  console.error(
    `Reattach this terminal with ${reconnect} --process ${handle.id}`,
  )
  try {
    const status = await terminal(handle)
    if (status === undefined)
      throw new Error(
        `Terminal disconnected. Reattach with ${reconnect} --process ${handle.id}`,
      )
    process.exitCode = status
  } finally {
    console.error(
      `Reconnect with ${reconnect}. Stop with hermitbox sandbox stop ${box.id}.`,
    )
  }
}

export async function agentCommand(
  group: 'create' | 'connect' | 'fork',
  args: string[],
) {
  const [name, ...rest] = args
  if (group === 'create' && (name as AgentFlag) === '--list') {
    console.log(
      'Usage: hermitbox create <agent> [--env <name>] | npm:<package>@<version> | pip:<package>==<version> | <https-url>\nA package or an HTTPS release needs --bin <name>; an HTTPS release also needs --sha256 <digest>.',
    )
    console.log([...agents.keys()].join(', '))
    return
  }
  if (!name || name.startsWith('-'))
    throw new Error(
      `Usage: hermitbox ${group} ${group === 'create' ? '<agent>' : '<sandbox-id>'}. Run 'hermitbox ${group} --help' for details.`,
    )
  if (group === 'connect' && rest.includes('--env' satisfies AgentFlag))
    throw new Error(
      'Use hermitbox create <agent> --env <name> to pass credentials to a fresh sandbox. Reattach a running session with --process <process-id>.',
    )
  const credentials = publicCredentials()
  const client = publicClient(credentials)
  if (group === 'fork') {
    if (rest.length) throw new Error('Usage: hermitbox fork <sandbox-id>')
    const source = await client.sandbox(name, { wake: false })
    const snapshot = await source.snapshot()
    try {
      const { idle: sourceIdle, labels } = source.toJSON()
      return await snapshot.fork({
        start: true,
        ...(sourceIdle === undefined ? {} : { idle: sourceIdle }),
        labels,
      })
    } catch (error) {
      // Admission rejects the sandbox before saving an intent that needs this snapshot.
      if (
        error instanceof HermitboxError &&
        error.status === StatusCodes.FORBIDDEN &&
        error.code === 'limit_exceeded'
      )
        await snapshot
          .delete()
          .catch(() =>
            console.error(
              `Could not remove snapshot ${snapshot.id} from sandbox ${source.id}.`,
            ),
          )
      throw error
    }
  }
  const processOption =
    group === 'connect' ? rest.indexOf('--process' satisfies AgentFlag) : -1
  let processId: string | undefined
  if (processOption >= 0) {
    processId = rest[processOption + 1]
    if (!processId || processId.startsWith('--'))
      throw new Error('--process requires the process id printed on attachment')
    rest.splice(processOption, 2)
  }
  const { bin, digest, values } = sessionOptions(rest)
  if (group === 'create')
    return enter(
      await makeAgent(
        client,
        credentials.url,
        agentRecipe(name, bin, digest),
        Object.keys(values).length > 0,
      ),
      values,
    )
  if (bin || digest)
    throw new Error('Install options apply to hermitbox create')
  const box = await client.sandbox(name, { wake: false })
  if (!box.toJSON().labels?.[label])
    throw new Error(
      'This sandbox has no coding agent; use hermitbox sandbox terminal',
    )
  await enter(box, values, processId)
}
