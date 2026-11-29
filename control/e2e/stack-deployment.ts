// SPDX-License-Identifier: AGPL-3.0-only
/** Close the catalog test's nodes, containers and database even if the sandbox API stops responding. */
import { onTestFinished } from 'bun:test'
import { MINUTE_MS } from '../src/durations.ts'
import { agentDeployment } from './agent-context.ts'

export async function withStackDeployment(
  options: Parameters<typeof agentDeployment>[1],
  run: (
    deployment: Awaited<ReturnType<typeof agentDeployment>>,
  ) => Promise<void>,
) {
  let finished = false
  const starting = agentDeployment('container', options)
  onTestFinished(async () => {
    finished = true
    // The test itself reports a rejected setup. A timed-out setup can still return a live deployment.
    const deployment = await starting.catch(() => undefined)
    await deployment?.close()
  }, MINUTE_MS)
  const deployment = await starting
  if (!finished) await run(deployment)
}
