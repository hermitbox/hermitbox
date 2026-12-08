// SPDX-License-Identifier: AGPL-3.0-only
/** Release-authenticated fleet bootstrap bytes and their signing statement; no runtime signing key. */
import { createHash } from 'node:crypto'
import nodeSchema from '../../openapi/node-writes.openapi.json' with {
  type: 'json',
}
import { HERMITBOX_VERSION } from './generated/release.ts'
import { isReleaseVersion } from './release-version.ts'
import type { UpgradeOffer } from './wire.ts'

export type BootstrapOffer = UpgradeOffer
export const bootstrapHash = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex')
export function bootstrapStatement(version: string, sha256: string) {
  if (!isReleaseVersion(version) || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error('Invalid bootstrap release statement')
  return `hermitbox join bootstrap\n${version}\n${sha256}\n`
}
export const BOOTSTRAP_SIGNATURE_SUFFIX = '.bootstrap.sig'
export const BOOTSTRAP_SIGNATURE_ASSET = `hermitboxd${BOOTSTRAP_SIGNATURE_SUFFIX}`
// Bounded host staging, including endpoints that lie about Content-Length; never a code-size claim.
export const MAX_BOOTSTRAP_BINARY_BYTES = 128 * 1024 ** 2
/** Private directory where the PQ-capable CLI stages verified-transport binaries before invoking bootstrap.sh. */
export const BOOTSTRAP_ASSETS_DIR_ENV = 'HERMITBOX_JOIN_ASSETS'

export function joinBootstrapScript(
  template: string,
  daemonJson: string,
  daemonHash: string,
  agentHash: string,
) {
  for (const hash of [daemonHash, agentHash])
    if (!/^[a-f0-9]{64}$/.test(hash))
      throw new Error('Invalid bootstrap asset digest')
  const prepare = String.raw`dir=${'${'}${BOOTSTRAP_ASSETS_DIR_ENV}:?release assets directory is missing}
[ -d "$dir" ] && [ ! -L "$dir" ] || fail "release assets directory is invalid"
[ -f "$dir/hermitboxd" ] && [ ! -L "$dir/hermitboxd" ] || fail "hermitboxd asset is missing"
[ -f "$dir/hermitbox-agent" ] && [ ! -L "$dir/hermitbox-agent" ] || fail "hermitbox-agent asset is missing"
printf '%s  hermitboxd\n%s  hermitbox-agent\n' '${daemonHash}' '${agentHash}' > "$dir/assets.sha256"
(cd "$dir" && sha256sum -c --quiet assets.sha256) || fail "release asset verification failed; nothing was installed or executed"
if [ "$#" -gt 0 ] && [ "$1" = --verify-only ]; then exit 0; fi
[ "$(id -u)" = 0 ] || fail "run it as root"`
  return template
    .replace('@DAEMON_JSON@', daemonJson.trimEnd())
    .replace('@DAEMON_FETCH@', '')
    .replace('@ROOT_CHECK@', '')
    .replace('@PREPARE@', prepare)
    .replace(
      '@AGENT_INSTALL@',
      `install -D -m 0755 "$dir/hermitbox-agent" '${nodeSchema['x-hermitbox-agent'].defaultBinary}'`,
    )
}
export function bootstrapOffer(
  script: string,
  signature?: string,
): BootstrapOffer {
  return {
    version: HERMITBOX_VERSION,
    sha256: bootstrapHash(script),
    ...(signature ? { signature } : {}),
  }
}
