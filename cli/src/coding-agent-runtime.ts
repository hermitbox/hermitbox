// SPDX-License-Identifier: AGPL-3.0-only
/** A process-tier template can bootstrap the same pinned runtimes as the host tool bundle. */

import x64 from '../../templates/process-tools/artifacts.json'
import arm from '../../templates/process-tools/artifacts-aarch64.json'

export function portableRuntime(kind: 'node' | 'python-standalone') {
  const branches = [
    ['x86_64', x64],
    ['aarch64', arm],
  ] as const
  const choices = branches.map(([arch, entries]) => {
    const artifact = entries.find((a) => a.name === kind)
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
