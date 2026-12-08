// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What a new host fetches from the node endpoint before it has an identity, with no
 * authentication: nothing here is secret, and the host checks each piece before using it
 * (docs/fleet-operations.md, "Adding a node"; hermitboxd's docs/reference/protocol.md).
 *
 * - `GET /fleet/v1/ca.pem`: the fleet CA, fetched without trusting the connection and checked
 *   against the join token's hash.
 * - `GET /fleet/v1/join.sh`: join.sh, beside this file, with daemon.json written into it.
 * - `GET /fleet/v1/bootstrap.sh` and `…/bootstrap.json`: release-authenticated bootstrap and
 *   detached signature metadata. The independently installed CLI verifies before execution.
 * - `GET /fleet/v1/blocklyd` and `…/blocklyd.sha256`: the static hermitboxd this control plane's
 *   image carries, and its hash in `sha256sum -c` form. A process without it starts as usual
 *   and answers 404, saying so.
 * - `GET /fleet/v1/blocklyd.json`: that hermitboxd as an upgrade offer, version, sha256 and release
 *   signature, which an enrolled node's `hermitboxd upgrade` asks for.
 *
 * `hermitboxdRelease` says which version that hermitboxd is, and its release's signature, for the
 * upgrade rollout (registry/upgrades.ts). The signature is the release's `hermitboxd.sig`, which the
 * image carries beside the binary; the control plane can't make one, and only passes it on.
 * Enrollment and what follows it are node-endpoint.ts.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Hono } from 'hono'
import { StatusCodes } from 'http-status-codes'
import releaseKeysPem from '../../deploy/release-keys.pem' with { type: 'text' }
import nodeSchema from '../../openapi/node-writes.openapi.json' with {
  type: 'json',
}
import { SECOND_MS } from './durations.ts'
import {
  BOOTSTRAP_SIGNATURE_SUFFIX,
  bootstrapOffer,
  joinBootstrapScript,
} from './join-bootstrap.ts'
import {
  RELEASE_SIGNATURE_BYTES,
  verifyReleaseKey,
} from './release-signature.ts'
import type { UpgradeOffer } from './wire.ts'

async function readOptionalFile(path: string): Promise<Buffer | null> {
  return readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

/**
 * The release's signature beside `bin` (`<bin>.sig`), in hex; null when there is none, saying so
 * when there is a file that isn't one.
 */
async function signatureOf(
  bin: string,
  suffix = '.sig',
): Promise<string | null> {
  const signature = await readOptionalFile(`${bin}${suffix}`)
  if (signature === null) return null
  if (signature.length === RELEASE_SIGNATURE_BYTES)
    return signature.toString('hex')
  console.error(
    `fleet: ${bin}.sig is ${signature.length} bytes, not a signature, so it isn't passed on`,
  )
  return null
}

/**
 * The version (from its `--version`), sha256 and release signature of the hermitboxd at `bin`, read
 * once as the process starts; null, saying why, when there is none or it doesn't run here.
 */
export async function hermitboxdRelease(
  bin: string,
): Promise<UpgradeOffer | null> {
  const binary = await readOptionalFile(bin)
  if (binary === null) return null
  const printed = await promisify(execFile)(bin, ['--version'], {
    timeout: 10 * SECOND_MS,
  }).catch((error: Error) => {
    console.error(
      `fleet: ${bin} --version failed, so no node is offered it: ${error.message}`,
    )
    return null
  })
  const version = /^hermitboxd (\S+)\s*$/.exec(printed?.stdout ?? '')?.[1]
  if (printed !== null && version === undefined)
    console.error(
      `fleet: ${bin} --version printed no version, so no node is offered it`,
    )
  if (version === undefined) return null
  const sha256 = createHash('sha256').update(binary).digest('hex')
  const signature = await signatureOf(bin)
  const matched =
    signature === null
      ? null
      : verifyReleaseKey(
          releaseKeysPem,
          Buffer.from(`hermitboxd release\n${version}\n${sha256}\n`),
          Buffer.from(signature, 'hex'),
        )
  return {
    version,
    sha256,
    ...(signature === null ? {} : { signature }),
    ...(matched === null
      ? {}
      : {
          keyId: matched.id,
          algorithm: matched.algorithm,
          role: matched.role,
        }),
  }
}

export function joinRoutes(options: {
  caPem: string | (() => string)
  hermitboxdBin: string
  agentBin?: string
  /** A detached signature file carries no signing authority; the host independently verifies it. */
  bootstrapSignatureFile?: string
  /** `hermitboxdRelease(hermitboxdBin)`, read as the process started. */
  release: UpgradeOffer | null
}): Hono {
  const app = new Hono()
  const agentBin =
    options.agentBin ?? nodeSchema['x-hermitbox-agent'].defaultBinary
  const agentInstall = existsSync(agentBin)
    ? `
curl -fsS --cacert "$ca" "$url/fleet/v1/hermitbox-agent" -o "$dir/hermitbox-agent" || fail "hermitbox-agent could not be downloaded"
curl -fsS --cacert "$ca" "$url/fleet/v1/hermitbox-agent.sha256" -o "$dir/hermitbox-agent.sha256"
(cd "$dir" && sha256sum -c --quiet hermitbox-agent.sha256) || fail "hermitbox-agent checksum verification failed"
install -D -m 0755 "$dir/hermitbox-agent" '${nodeSchema['x-hermitbox-agent'].defaultBinary}'
`
    : ''
  // Read once, from beside this file: join.sh is the control plane's, and daemon.json is the pinned
  // hermitboxd release's (scripts/blocklyd.ts).
  const daemonJson = readFileSync(
    process.env.HERMITBOX_ASSET_DIR
      ? join(process.env.HERMITBOX_ASSET_DIR, 'daemon.json')
      : new URL('./daemon.json', import.meta.url),
    'utf8',
  )
  const daemonFetch = `dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
curl -sS --fail-with-body --cacert "$ca" "$url/fleet/v1/blocklyd" -o "$dir/hermitboxd" ||
  fail "hermitboxd couldn't be downloaded: $(head -c 300 "$dir/hermitboxd" 2>/dev/null)"
curl -fsS --cacert "$ca" "$url/fleet/v1/blocklyd.sha256" -o "$dir/hermitboxd.sha256"
(cd "$dir" && sha256sum -c --quiet hermitboxd.sha256) || fail "the hermitboxd downloaded doesn't match its sha256, so it wasn't installed"`
  const template = readFileSync(
    process.env.HERMITBOX_ASSET_DIR
      ? join(process.env.HERMITBOX_ASSET_DIR, 'join.sh')
      : new URL('./join.sh', import.meta.url),
    'utf8',
  )
  const script = template
    .replace('@DAEMON_JSON@', daemonJson.trimEnd())
    .replace('@AGENT_INSTALL@', agentInstall)
    .replace('@DAEMON_FETCH@', daemonFetch)
    .replace('@ROOT_CHECK@', '[ "$(id -u)" = 0 ] || fail "run it as root"')
    .replace('@PREPARE@', '')
  const verifiedScript =
    options.release && existsSync(agentBin)
      ? joinBootstrapScript(
          template,
          daemonJson,
          options.release.sha256,
          createHash('sha256').update(readFileSync(agentBin)).digest('hex'),
        )
      : null
  const missing = (c: {
    text: (text: string, status: typeof StatusCodes.NOT_FOUND) => Response
  }) =>
    c.text(
      `This control plane has no hermitboxd to hand out: ${options.hermitboxdBin} is missing. Its image carries ` +
        'one (apps/control/Dockerfile); elsewhere, set HERMITBOX_HERMITBOXD_BIN to a static hermitboxd.\n',
      StatusCodes.NOT_FOUND,
    )

  app.get('/fleet/v1/ca.pem', (c) =>
    c.body(
      typeof options.caPem === 'function' ? options.caPem() : options.caPem,
      StatusCodes.OK,
      {
        'content-type': 'application/x-pem-file',
      },
    ),
  )
  app.get('/fleet/v1/join.sh', (c) =>
    c.body(script, StatusCodes.OK, { 'content-type': 'text/x-shellscript' }),
  )
  app.get('/fleet/v1/bootstrap.sh', (c) =>
    verifiedScript === null
      ? missing(c)
      : c.body(verifiedScript, StatusCodes.OK, {
          'content-type': 'text/x-shellscript',
        }),
  )
  app.get('/fleet/v1/bootstrap.json', async (c) =>
    verifiedScript === null
      ? missing(c)
      : c.json(
          bootstrapOffer(
            verifiedScript,
            (await signatureOf(
              options.bootstrapSignatureFile ??
                `${options.hermitboxdBin}${BOOTSTRAP_SIGNATURE_SUFFIX}`,
              '',
            )) ?? undefined,
          ),
        ),
  )
  app.get('/fleet/v1/blocklyd', async (c) => {
    const binary = await readOptionalFile(options.hermitboxdBin)
    if (binary === null) return missing(c)
    return c.body(new Uint8Array(binary), 200, {
      'content-type': 'application/octet-stream',
    })
  })
  app.get('/fleet/v1/blocklyd.sha256', async (c) => {
    const binary = await readOptionalFile(options.hermitboxdBin)
    if (binary === null) return missing(c)
    return c.text(
      `${createHash('sha256').update(binary).digest('hex')}  hermitboxd\n`,
    )
  })
  app.get('/fleet/v1/blocklyd.json', (c) =>
    options.release === null ? missing(c) : c.json(options.release),
  )
  for (const checksum of [false, true])
    app.get(
      `/fleet/v1/hermitbox-agent${checksum ? '.sha256' : ''}`,
      async (c) => {
        const binary = await readOptionalFile(agentBin)
        if (binary === null)
          return c.text(
            'This control plane has no static agent; set HERMITBOX_AGENT_BIN.\n',
            StatusCodes.NOT_FOUND,
          )
        return checksum
          ? c.text(
              `${createHash('sha256').update(binary).digest('hex')}  hermitbox-agent\n`,
            )
          : c.body(new Uint8Array(binary), StatusCodes.OK, {
              'content-type': 'application/octet-stream',
            })
      },
    )
  return app
}
