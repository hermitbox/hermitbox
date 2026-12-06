// SPDX-License-Identifier: Apache-2.0
/**
 * The Run button's backend: one throwaway sandbox per click. It takes a lease from
 * `capacity.ts` (counted against the address's runs, not its sessions), makes a sandbox with the
 * playground's limits and no network, runs the code with `sh -c` under a time limit, deletes the
 * sandbox and releases the lease. The sandbox's own short `ttl` and the lease's expiry clean up
 * if the Worker stops half way. The page that embeds the button never sees the Hermitbox key.
 */

import { StatusCodes } from 'http-status-codes'
import {
  type ExecOutcome,
  HermitboxApi,
  HermitboxFailure,
  imageRequest,
} from './hermitbox.ts'
import { readLimits, SECOND_MS } from './limits.ts'
import type { Env } from './runtime.ts'

/** The longest code a Run button may send. */
export const MAX_CODE_CHARS = 8192
/** How long the code may run. */
const RUN_TIMEOUT_S = 20
/** How long a run's sandbox and lease may outlive a Worker that never deletes them. */
const RUN_LIFETIME_S = 90

export type RunResult = ExecOutcome & {
  timings: { makeMs: number; runMs: number; deleteMs: number }
}

async function capacity(env: Env, path: string, body: unknown) {
  return env.CAPACITY.get(env.CAPACITY.idFromName('global')).fetch(
    new Request(`https://capacity/${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  )
}

/** Checks the code before anything is made: text, not empty, not too long. */
export function readCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (!value.trim() || value.length > MAX_CODE_CHARS) return undefined
  return value
}

export async function runOnce(
  env: Env,
  code: string,
  address: string,
  api = new HermitboxApi({
    url: env.HERMITBOX_API_URL,
    key: env.HERMITBOX_API_KEY,
  }),
): Promise<RunResult> {
  const limits = readLimits(env)
  const lease = crypto.randomUUID()
  const admitted = await capacity(env, 'admit', {
    lease,
    session: `run:${lease}`,
    address,
    fresh: true,
    kind: 'run',
    expiresAt: Date.now() + RUN_LIFETIME_S * SECOND_MS,
  })
  if (!admitted.ok) {
    const { reason, ...wait } = (await admitted.json()) as {
      reason: string
      retryAfterS?: number
      capacity?: number
    }
    throw new HermitboxFailure(
      StatusCodes.TOO_MANY_REQUESTS,
      reason,
      reason,
      wait.retryAfterS === undefined ? undefined : wait,
    )
  }
  let box: string | undefined
  try {
    const made = await api.make({
      ...imageRequest(env.PLAY_IMAGE as string | undefined),
      network: 'none',
      ttl: RUN_LIFETIME_S,
      resources: {
        cpuMillis: limits.cpuMillis,
        memoryMb: limits.memoryMb,
        pidsLimit: limits.pidsLimit,
      },
      require: ['memory-limit', 'cpu-limit', 'private-pids'],
      labels: { demo: 'play', kind: 'run' },
    })
    box = made.value.id
    const ran = await api.exec(box, ['sh', '-c', code], RUN_TIMEOUT_S)
    const deleted = await api.delete(box)
    box = undefined
    return {
      ...ran.value,
      timings: { makeMs: made.ms, runMs: ran.ms, deleteMs: deleted.ms },
    }
  } finally {
    if (box) await api.delete(box).catch(() => undefined)
    await capacity(env, 'release', { lease }).catch(() => undefined)
  }
}
