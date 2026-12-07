/**
 * Forking an agent with its machine: a new agent object gets the parent's
 * conversation, its turns used and its page log, and a rewind point of its
 * Linux copied row by row, then runs on from there on its own.
 *
 * The parent takes the point (and is left asleep there), copies are made
 * page by page between the two objects, and the new agent becomes that
 * point. Not for the caps (gate.ts) or the routes (worker.ts).
 */
import type { Made } from './agent.ts'
import type { Env } from './env.ts'
import { limits } from './limits.ts'
import { POINT_TABLES, type PointTable } from './linux/points.ts'

/** How often a fork asks an awake parent again whether it has slept. */
const FORK_POLL_MS = 500

export type Forked =
  | { ok: true; id: string; name: string }
  | { ok: false; status: number; error: string }

/** Forks agent `from` into a new agent `id` the gate has admitted, with its
 * own deadlines. */
export async function forkAgent(
  env: Env,
  from: string,
  id: string,
  deadlines: Pick<Made, 'createdAt' | 'expiresAt' | 'maxAt'>,
): Promise<Forked> {
  const source = env.LinuxAgent.get(env.LinuxAgent.idFromName(from))
  const target = env.LinuxAgent.get(env.LinuxAgent.idFromName(id))
  const point = `fork-${id.slice(0, 12)}`
  const name = `agent-${id.slice(0, 4)}`
  // A parent that has just woken from its snapshot asks for a moment (agent.ts).
  let what = await source.forkFrom(point)
  for (
    let waited = 0;
    'awake' in what && waited < limits.forkWaitMs;
    waited += FORK_POLL_MS
  ) {
    await new Promise((resolve) => setTimeout(resolve, FORK_POLL_MS))
    what = await source.forkFrom(point)
  }
  if ('awake' in what)
    return {
      ok: false,
      status: 409,
      error: `The agent's Linux has only just woken from its snapshot; fork it again in a few seconds.`,
    }
  if ('error' in what) return { ok: false, status: 409, error: what.error }
  try {
    await target.becomeFork({ id, name, ...deadlines }, what)
    for (const table of Object.keys(POINT_TABLES) as PointTable[]) {
      let after = 0
      for (;;) {
        const page = await source.forkRows(point, table, after)
        await target.putForkRows(point, table, page.rows)
        after = page.last
        if (page.done) break
      }
    }
    await target.adoptFork(point, deadlines.expiresAt)
  } catch (error) {
    await source.forkDone(null)
    // The half-made fork isn't a made agent (no deadline stored), and its
    // expiry, scheduled by becomeFork(), deletes its rows.
    throw error
  }
  await source.forkDone(name)
  return { ok: true, id, name }
}
