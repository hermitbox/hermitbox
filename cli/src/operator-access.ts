// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Where the operator commands (`node`, `key`, `project`, `doctor --fleet`) reach the operator API,
 * and with which token. A user or container installation's operator listens on a port its
 * supervisor chose at start and keeps its token in the installation's credentials, so the CLI run
 * by the same user finds both there. It is not for the public API, which `client.json` gives.
 */
import { join } from 'node:path'
import { IMAGE_PORTS } from '../../deploy/local-layout.ts'
import {
  readInstallation,
  readOwnedJson,
  supervisor,
} from './up-local-record.ts'
import { containerPaths, type LocalPaths, userPaths } from './up-paths.ts'
import { selectPreset } from './up-preset.ts'

/** The server preset's operator listener, where an installation of this user's doesn't say. */
const SERVER_OPERATOR_API = `http://127.0.0.1:${IMAGE_PORTS.operator}`

/** The paths of this user's user or container installation, by the preset `up` would take. */
function installedPaths(): LocalPaths | undefined {
  try {
    const preset = selectPreset(undefined)
    if (preset === 'user') return userPaths()
    if (preset === 'container') return containerPaths()
  } catch {
    return
  }
}
/** The operator API of a running user or container installation, which listens on a port it
 * chose at start and keeps its token in its own credentials, or undefined without one. */
export function localOperator(paths = installedPaths()) {
  const record = paths && readInstallation(paths)
  if (!record) return
  let running: ReturnType<typeof supervisor>
  try {
    running = supervisor(record)
  } catch {
    return
  }
  if (!running?.ready || !running.operatorPort) return
  const token = readOwnedJson<{ operator?: unknown }>(
    join(record.paths.config, 'credentials.json'),
  )?.operator
  if (typeof token !== 'string' || !token) return
  return { url: `http://127.0.0.1:${running.operatorPort}`, token }
}
/** Where the operator API is and its token: what the environment names, else this user's own
 * installation's, else the server preset's address with the environment's token. */
export function operatorAccess(env = process.env, local = localOperator) {
  const named = env.HERMITBOX_OPERATOR_API
  const own = named ? undefined : local()
  const token = env.HERMITBOX_OPERATOR_TOKEN ?? own?.token
  if (!token)
    throw new Error(
      'Set HERMITBOX_OPERATOR_TOKEN, or run this as the user whose hermitbox up is running',
    )
  return { base: named ?? own?.url ?? SERVER_OPERATOR_API, token }
}
