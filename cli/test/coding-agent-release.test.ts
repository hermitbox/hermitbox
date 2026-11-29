// SPDX-License-Identifier: AGPL-3.0-only
/** Release downloads identify the installer and must authenticate their bytes before writing the executable. */
import { expect, test } from 'bun:test'
import { installAgentRelease } from '../../sdk/typescript/src/coding-agent-release.ts'

test.each([
  ['cursor', '2026.11.22-e9042b2'],
  ['crush', 'v0.102.0'],
])(
  '%s release requests identify hermitbox and reject a different archive',
  (name, version) => {
    const fixture = `import io, pathlib, sys, tempfile
from unittest.mock import patch
script, name, version = sys.argv[1:]
with tempfile.TemporaryDirectory() as tmp:
    def fetch(request, timeout):
        assert request.get_header("User-agent").startswith("hermitbox")
        assert request.full_url.startswith("https://") and timeout > 0
        return io.BytesIO(b"fixture with a different digest")
    sys.argv = ["install", name, version, str(pathlib.Path(tmp) / name)]
    with patch("urllib.request.urlopen", fetch), patch("platform.machine", return_value="x86_64"):
        try:
            exec(script)
        except ValueError as error:
            assert str(error) == "Release digest mismatch"
        else:
            raise AssertionError("Expected a digest mismatch")
    assert list(pathlib.Path(tmp).iterdir()) == []
`
    const result = Bun.spawnSync([
      'python3',
      '-c',
      fixture,
      installAgentRelease,
      name,
      version,
    ])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  },
)
