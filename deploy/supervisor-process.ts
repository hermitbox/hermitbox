// SPDX-License-Identifier: AGPL-3.0-only
/** Identify the supervisor across CLI invocations without trusting a reused process id. */
import { readFileSync } from 'node:fs'
import type { Guarantee } from '../control/src/guarantees.ts'

export type ProcessLimits = Pick<
  Record<Guarantee, boolean>,
  'memory-limit' | 'cpu-limit'
>

export function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // proc_pid_stat(5): starttime is field 22; field 3 follows the final comm parenthesis.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)
    return fields[0] === 'Z' || fields[0] === 'X' ? undefined : fields[19]
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ESRCH') return undefined
    throw error
  }
}
