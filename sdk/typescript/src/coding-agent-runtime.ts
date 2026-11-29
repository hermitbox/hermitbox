// SPDX-License-Identifier: Apache-2.0
/** A process-tier template can bootstrap the same pinned runtimes as the host tool bundle. */

import { AGENT_RUNTIMES } from './generated/coding-agents.ts'

export function portableRuntime(kind: 'node' | 'python-standalone') {
  const choices = Object.entries(AGENT_RUNTIMES).map(([arch, runtimes]) => {
    const artifact = runtimes[kind]
    if (!artifact) throw new Error(`Missing pinned ${kind} for ${arch}`)
    return `${arch}) url='${artifact.url}'; digest='${artifact.sha256}' ;;`
  })
  return `case "$(uname -m)" in ${choices.join(' ')} *) echo 'No published agent runtime for this architecture' >&2; exit 1 ;; esac
mkdir -p "$PWD/.hermitbox-coding-agent/runtime"
archive="$PWD/.hermitbox-coding-agent/runtime.download"
curl --fail --location --proto '=https' --proto-redir '=https' --retry 3 --output "$archive" "$url"
printf '%s  %s\\n' "$digest" "$archive" | sha256sum --check -
tar -xf "$archive" --strip-components=1 -C "$PWD/.hermitbox-coding-agent/runtime"
rm -- "$archive"
export PATH="$PWD/.hermitbox-coding-agent/runtime/bin:$PATH"`
}
