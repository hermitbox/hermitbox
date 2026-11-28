# SPDX-License-Identifier: AGPL-3.0-only
"""The native tool template's pinned archives (artifacts.json), read under the templates' one retry policy.

Every workflow that builds the image fills its build cache first, the same way:

    python3 templates/native-tools/inputs.py templates/native-tools/cache

Each archive comes from the input mirror's copy of its digest, then its pinned address with
retries (../archive_retry.py), and is written as `<name>.download` once its bytes match the pin.
Inside the build, artifacts.py takes each from that cache and reads one that is missing the same
way. The pinned digest alone decides what is kept. Not for the Debian packages (install.py) or
for unpacking anything.
"""
import hashlib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent
# The templates' one retry policy: one directory up here, beside this file in the image.
sys.path.insert(0, str(ROOT.parent))
import archive_retry  # noqa: E402

ARTIFACTS = json.loads((ROOT / 'artifacts.json').read_text())


def cached(artifact, cache):
    return pathlib.Path(cache, artifact['name'] + '.download')


def matches(data, artifact):
    return hashlib.sha256(data).hexdigest() == artifact['sha256']


def download(artifact):
    data = archive_retry.request(artifact['url'], lambda response: response.read(), sha256=artifact['sha256'])
    if not matches(data, artifact):
        raise SystemExit('Artifact hash mismatch: ' + artifact['name'])
    return data


def read(artifact, cache):
    """The artifact's pinned bytes: the cache's copy, or a download when the cache has none."""
    path = cached(artifact, cache)
    if not path.is_file():
        return download(artifact)
    data = path.read_bytes()
    if not matches(data, artifact):
        raise SystemExit('Artifact hash mismatch: ' + artifact['name'])
    return data


def fill(cache, artifacts=ARTIFACTS):
    """Put each artifact's pinned bytes in cache, replacing a copy whose bytes are not the pin's."""
    cache = pathlib.Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    for artifact in artifacts:
        path = cached(artifact, cache)
        if path.is_file() and matches(path.read_bytes(), artifact):
            print('Cached', artifact['name'], flush=True)
            continue
        partial = path.with_name(path.name + '.partial')
        partial.write_bytes(download(artifact))
        partial.replace(path)
        print('Verified', artifact['name'], flush=True)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('usage: inputs.py CACHE')
    fill(sys.argv[1])
