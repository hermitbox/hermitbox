// SPDX-License-Identifier: AGPL-3.0-only
/** Public SDK convenience defaults. Raw make requests retain image entrypoints. */

import agent from '../../agent/openapi.json'
import node from '../../openapi/node-reads.openapi.json'
import { DAY_S, HOUR_S, MINUTE_S, SECOND_MS } from './durations.ts'
import { VM_CPU_MILLIS } from './isolation.ts'
export const SDK_DEFAULTS = {
  stdinBytes: node['x-hermitbox-agent'].maxRequestBytes,
  guestFrameBytes: node['x-hermitbox-wasm'].maxHttpFrameBytes,
  archiveBytes: node['x-hermitbox-agent'].archiveBytes,
  archiveEntries: node['x-hermitbox-agent'].archiveEntries,
  agentVersion: agent['x-hermitbox-agent-version'],
  secondMs: SECOND_MS,
  captureBytes: node['x-hermitbox-agent'].captureBytes,
  logProcess: agent.components.schemas.Chunk.properties.process.default,
  tokenRenewBeforeSeconds: node['x-hermitbox-agent'].tokenClockSkewSeconds,
  gitTimeoutSeconds: 5 * MINUTE_S,
  // A template's build steps install and import whole toolchains: not an interactive command.
  templateStepTimeoutSeconds: 10 * MINUTE_S,
  runTimeoutSeconds:
    node.components.schemas.ExecRequest.properties.timeoutSeconds.default,
  sparePorts: 3,
  units: { s: 1, m: MINUTE_S, h: HOUR_S, d: DAY_S },
  fileChunkBytes: 32 * 1024,
  // The vm tier takes CPU in whole vCPUs: cpuMillis a multiple of this.
  vmCpuMillis: VM_CPU_MILLIS,
  entrypoint: [
    'sh',
    '-c',
    'trap \'kill "$child"; exit 0\' TERM INT; tail -f /dev/null & child=$!; wait "$child"',
  ],
}
