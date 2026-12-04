// SPDX-License-Identifier: AGPL-3.0-only
/** Authenticate bootstrap code with compiled release keys before invoking it on the host.
 * Parts (`./`): `join-trust.ts` owns release/token validation; `join-download.ts` owns bounded TLS reads.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BOOTSTRAP_ASSETS_DIR_ENV,
  bootstrapHash,
  MAX_BOOTSTRAP_BINARY_BYTES,
} from '../../control/src/join-bootstrap.ts'
import { JOIN_TOKEN_ENV } from '../../control/src/join-token.ts'
import { pinnedJoinDownloads } from './join-download.ts'
import { joinTarget, verifyBootstrapOffer } from './join-trust.ts'

/** The most a bootstrap offer (`bootstrap.json`) may be. */
export const BOOTSTRAP_OFFER_BYTES = 16 * 1024

/** The join token an operator gave in the environment, which no other account can read. */
export function joinTokenFromEnvironment(): string {
  const token = process.env[JOIN_TOKEN_ENV]
  if (!token) throw new Error(`Set ${JOIN_TOKEN_ENV} to the fleet join token`)
  return token
}

export async function joinHost(
  token: string,
  options: {
    /** Explicit local trust for isolated callers/tests; never obtained from token, endpoint or environment. */
    trustedKeys?: string
    verifyOnly?: boolean
    args?: string[]
  } = {},
) {
  const target = joinTarget(token)
  const downloads = await pinnedJoinDownloads(target.url, target.hash)
  const metadata = JSON.parse(
    (await downloads.get('bootstrap.json', BOOTSTRAP_OFFER_BYTES)).toString(),
  )
  const offer = verifyBootstrapOffer(metadata, options.trustedKeys)
  const script = await downloads.get('bootstrap.sh', 256 * 1024)
  if (bootstrapHash(script) !== offer.sha256)
    throw new Error('Bootstrap digest verification failed')
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-verified-join-'))
  try {
    const file = join(dir, 'bootstrap.sh'),
      ca = join(dir, 'ca.pem'),
      secret = join(dir, 'token'),
      assets = join(dir, 'assets')
    mkdirSync(assets, { mode: 0o700 })
    await downloads.toFile(
      'blocklyd',
      join(assets, 'hermitboxd'),
      MAX_BOOTSTRAP_BINARY_BYTES,
    )
    await downloads.toFile(
      'hermitbox-agent',
      join(assets, 'hermitbox-agent'),
      MAX_BOOTSTRAP_BINARY_BYTES,
    )
    writeFileSync(file, script, { mode: 0o600, flag: 'wx' })
    writeFileSync(ca, downloads.ca, { mode: 0o600, flag: 'wx' })
    // The token goes by a private file, never an argument another account could read in /proc.
    writeFileSync(secret, `${token}\n`, { mode: 0o600, flag: 'wx' })
    const { [JOIN_TOKEN_ENV]: _, ...env } = process.env
    const child = Bun.spawn(
      [
        'sh',
        file,
        secret,
        ca,
        ...(options.verifyOnly ? ['--verify-only'] : (options.args ?? [])),
      ],
      {
        env: { ...env, [BOOTSTRAP_ASSETS_DIR_ENV]: assets },
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      },
    )
    if ((await child.exited) !== 0)
      throw new Error('Verified node bootstrap failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
