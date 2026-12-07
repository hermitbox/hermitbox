/**
 * The MCP server a signed-in client talks to: the Hermitbox SDK's sandbox
 * tools (run, read, write, snapshot, fork, sleep, wake) plus rewind and
 * list, on the machines of one sign-in.
 *
 * A fresh server is built for each request (the agents SDK's stateless
 * handler); everything that lasts is in the machines' Durable Objects. The
 * names, descriptions and input shapes follow the SDK's tools; each also
 * takes an optional `sandbox`, the id of one of the sign-in's machines
 * (its first one when left out), since a fork is a machine of its own.
 *
 * Not for OAuth or the page (worker.ts, authorize.ts).
 */
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { Env } from './env.ts'
import { limits } from './limits.ts'
import { POINT_TABLES, type PointTable } from './linux/points.ts'
import { random } from './machine.ts'

/** What a sign-in carries to every request (the grant's props). */
export interface SignIn {
  /** The sign-in's id: its machines answer only this. */
  owner: string
  /** Its first machine. */
  machine: string
}

const sandbox = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .optional()
  .describe("A machine's id from sandbox_list; the first machine when left out")

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Keeps the first `limit` bytes of `text`, and says whether it cut. */
function bound(text: string, limit: number): [string, boolean] {
  const bytes = encoder.encode(text)
  if (bytes.length <= limit) return [text, false]
  return [decoder.decode(bytes.subarray(0, limit)).replace(/�$/, ''), true]
}

function reply(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  }
}

export function createServer(env: Env, signIn: SignIn): McpServer {
  const server = new McpServer({ name: 'hermitbox-linux', version: '1.0.0' })
  const gate = () => env.GATE.get(env.GATE.idFromName('gate'))
  const machine = (id?: string) =>
    env.MACHINE.get(env.MACHINE.idFromName(id ?? signIn.machine))
  const tool = <T>(run: (input: T) => Promise<unknown>) => {
    return async (input: T) => {
      try {
        return reply(await run(input))
      } catch (error) {
        return failure(error)
      }
    }
  }

  server.registerTool(
    'sandbox_run',
    {
      description: 'Run a command and collect its bounded output',
      inputSchema: z.object({
        command: z.array(z.string()).min(1).max(256),
        sandbox,
      }),
    },
    tool(async ({ command, sandbox: id }) => {
      const r = await machine(id).run(signIn.owner, command)
      const [stdout, a] = bound(r.stdout, limits.outputBytes)
      const [stderr, b] = bound(
        r.stderr,
        limits.outputBytes - encoder.encode(stdout).length,
      )
      return { code: r.exitCode, stdout, stderr, truncated: a || b }
    }),
  )

  server.registerTool(
    'sandbox_read',
    {
      description: 'Read a UTF-8 file with bounded output',
      inputSchema: z.object({ path: z.string().max(4096), sandbox }),
    },
    tool(async ({ path, sandbox: id }) => {
      const [text, truncated] = bound(
        await machine(id).read(signIn.owner, path),
        limits.outputBytes,
      )
      return truncated ? { text, truncated, path } : { text }
    }),
  )

  server.registerTool(
    'sandbox_write',
    {
      description: 'Write a UTF-8 file',
      inputSchema: z.object({
        path: z.string().max(4096),
        text: z.string().max(limits.writeBytes),
        sandbox,
      }),
    },
    tool(async ({ path, text, sandbox: id }) => {
      await machine(id).write(signIn.owner, path, text)
      return { written: true }
    }),
  )

  server.registerTool(
    'sandbox_snapshot',
    {
      description: 'Snapshot sandbox data',
      inputSchema: z.object({ sandbox }),
    },
    tool(async ({ sandbox: id }) => {
      const s = await machine(id).snapshot(signIn.owner)
      return { id: s.id, state: 'asleep' }
    }),
  )

  server.registerTool(
    'sandbox_rewind',
    {
      description:
        'Put a sandbox back as it was at one of its snapshots: files, memory and processes',
      inputSchema: z.object({
        snapshot: z.string().min(1).max(128),
        sandbox,
      }),
    },
    tool(async ({ snapshot, sandbox: id }) => {
      await machine(id).rewind(signIn.owner, snapshot)
      return { id: id ?? signIn.machine, snapshot, state: 'asleep' }
    }),
  )

  server.registerTool(
    'sandbox_fork',
    {
      description: 'Fork a snapshot into a new sandbox',
      inputSchema: z.object({
        snapshot: z.string().min(1).max(128),
        key: z.string().optional(),
        sandbox,
      }),
    },
    tool(async ({ snapshot, key, sandbox: id }) =>
      fork(env, signIn, id ?? signIn.machine, snapshot, key),
    ),
  )

  server.registerTool(
    'sandbox_sleep',
    {
      description: 'Put the sandbox to sleep',
      inputSchema: z.object({ sandbox }),
    },
    tool(async ({ sandbox: id }) => {
      await machine(id).sleep(signIn.owner)
      return { id: id ?? signIn.machine, state: 'asleep' }
    }),
  )

  server.registerTool(
    'sandbox_wake',
    { description: 'Wake the sandbox', inputSchema: z.object({ sandbox }) },
    tool(async ({ sandbox: id }) => {
      await machine(id).wake(signIn.owner)
      return { id: id ?? signIn.machine, state: 'awake' }
    }),
  )

  server.registerTool(
    'sandbox_list',
    {
      description:
        "List this sign-in's sandboxes (its first one and its forks) with their state and snapshots",
      inputSchema: z.object({}),
    },
    tool(async () => {
      const ids = await gate().machines(signIn.owner, Date.now())
      return Promise.all(ids.map(({ id }) => machine(id).info(signIn.owner)))
    }),
  )

  return server
}

/** Makes a new machine from snapshot `snapshot` of machine `from`. */
async function fork(
  env: Env,
  signIn: SignIn,
  from: string,
  snapshot: string,
  key: string | undefined,
): Promise<{ id: string }> {
  const gate = env.GATE.get(env.GATE.idFromName('gate'))
  // A retried fork first: its machine exists even if its snapshot has gone.
  if (key !== undefined) {
    const done = await gate.keyedFork(signIn.owner, key)
    if (done?.ready) return { id: done.id }
    if (done)
      throw new Error(
        'A fork with this key is still being made. Try again in a few seconds.',
      )
  }
  const source = env.MACHINE.get(env.MACHINE.idFromName(from))
  // Checks the caller owns the source and the snapshot exists before anything is made.
  const info = await source.info(signIn.owner)
  if (!info.snapshots.some((s) => s.id === snapshot))
    throw new Error(`no snapshot ${snapshot}`)
  const id = random(16)
  const admission = await gate.fork(id, signIn.owner, key, Date.now())
  if (!admission.ok) throw new Error(admission.reason)
  if (admission.existing) return { id: String(admission.id) }
  const target = env.MACHINE.get(env.MACHINE.idFromName(id))
  try {
    await target.create({
      id,
      name: `${info.name}-fork`,
      owner: signIn.owner,
      expiresAt: admission.until,
      forkOf: { machine: from, snapshot },
    })
    for (const table of Object.keys(POINT_TABLES) as PointTable[]) {
      let after = 0
      for (;;) {
        const page = await source.snapshotRows(
          signIn.owner,
          snapshot,
          table,
          after,
        )
        await target.putSnapshotRows(signIn.owner, snapshot, table, page.rows)
        after = page.last
        if (page.done) break
      }
    }
    await target.adopt(signIn.owner, snapshot)
    await gate.ready(id)
  } catch (error) {
    // The half-made machine deletes itself at its deadline; it just isn't listed.
    await gate.drop(id)
    throw error
  }
  return { id }
}
