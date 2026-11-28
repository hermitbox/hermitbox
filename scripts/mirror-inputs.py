#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Copy verified pinned inputs to the input mirror (infra/cache/), as main's CI after a build.

Given the directories a build left its downloads in (process tools' `--cache`, the VM archive
caches), it hashes each file and uploads those whose SHA-256 a committed pin names
(`templates/**/*.json` by default) and the mirror lacks: HEAD first, then PUT with the run's
GitHub OIDC token for the mirror's audience. The mirror is a cache: an upload that fails is a
warning, and this script never fails the job for one.

Every request names hermitbox as archive_retry's do (`archive_retry.USER_AGENT`), since the
mirror's Browser Integrity Check refuses urllib's own User-Agent.

Not for reading inputs (templates/archive_retry.py) or for anything no pin names.

    scripts/mirror-inputs.py [--pins FILE]... DIRECTORY...
"""
import argparse
import datetime
import hashlib
from http import HTTPStatus
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REPOSITORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY / 'templates'))
import archive_retry  # noqa: E402

# The Worker's own origin is the audience its token check requires (infra/cache/src/oidc.ts).
AUDIENCE = archive_retry.INPUT_MIRROR
MAX_INPUT_BYTES = json.loads((REPOSITORY / 'infra/cache/limits.json').read_text())['maxInputBytes']
REQUEST_TIMEOUT = datetime.timedelta(minutes=2).total_seconds()
# GitHub's OIDC tokens live a few minutes; a long upload run asks for a fresh one before then.
TOKEN_KEPT = datetime.timedelta(minutes=4).total_seconds()
READ_BYTES = 1024 * 1024


def warn(message):
    print(f'::warning title=Input mirror::{message}', flush=True)


def pinned(paths):
    """Every SHA-256 a pin file names under a `sha256` key."""
    digests = set()

    def walk(value):
        if isinstance(value, dict):
            for key, item in value.items():
                if key == 'sha256' and isinstance(item, str) and archive_retry.SHA256.fullmatch(item):
                    digests.add(item)
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)
    for path in paths:
        try:
            walk(json.loads(Path(path).read_text()))
        except (OSError, ValueError) as error:
            warn(f'Pins not read from {path}: {error}')
    return digests


def named_digest(path):
    """The digest a cache names a file by: `<sha256>/<name>` or `<sha256>.archive`, else None."""
    for name in (path.parent.name, path.name.removesuffix('.archive')):
        if archive_retry.SHA256.fullmatch(name):
            return name
    return None


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def inputs(directories, pins):
    """(sha256, path) of each regular file whose bytes a pin names, once per digest; no link is followed."""
    found = {}
    for directory in directories:
        if not directory.is_dir():
            warn(f'No inputs at {directory}')
            continue
        for root, _, names in os.walk(directory):
            for name in sorted(names):
                path = Path(root, name)
                if path.is_symlink() or not path.is_file():
                    continue
                claimed = named_digest(path)
                if claimed is not None and (claimed not in pins or claimed in found):
                    continue
                actual = digest(path)
                if actual in pins:
                    found.setdefault(actual, path)
    return sorted(found.items())


class Token:
    """The run's OIDC token for the mirror, asked of GitHub again before it expires."""

    def __init__(self, environ=os.environ, clock=time.monotonic):
        self.url = environ.get('ACTIONS_ID_TOKEN_REQUEST_URL')
        self.bearer = environ.get('ACTIONS_ID_TOKEN_REQUEST_TOKEN')
        self.clock = clock
        self.value, self.at = None, None

    def available(self):
        return bool(self.url and self.bearer)

    def get(self):
        if self.value is None or self.clock() - self.at > TOKEN_KEPT:
            separator = '&' if urllib.parse.urlsplit(self.url).query else '?'
            address = f'{self.url}{separator}audience={urllib.parse.quote(AUDIENCE, safe="")}'
            headers = archive_retry.identified({'Authorization': 'bearer ' + self.bearer})
            request = urllib.request.Request(address, headers=headers)
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
                self.value = json.load(response)['value']
            self.at = self.clock()
        return self.value


def present(base, sha256):
    request = urllib.request.Request(f'{base}/sha256/{sha256}', method='HEAD', headers=archive_retry.identified())
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT):
            return True
    except urllib.error.HTTPError as error:
        error.close()
        if error.code == HTTPStatus.NOT_FOUND:
            return False
        raise


def upload(base, sha256, path, token):
    size = path.stat().st_size
    with path.open('rb') as body:
        request = urllib.request.Request(
            f'{base}/sha256/{sha256}', data=body, method='PUT',
            headers=archive_retry.identified({'Authorization': 'Bearer ' + token, 'Content-Length': str(size),
                                              'Content-Type': 'application/octet-stream'}))
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT):
            pass


def mirror(directories, pins, base, token):
    """Upload what the mirror lacks; return counts of uploaded, present, skipped and failed."""
    counts = dict(uploaded=0, present=0, skipped=0, failed=0)
    for sha256, path in inputs(directories, pins):
        if path.stat().st_size > MAX_INPUT_BYTES:
            counts['skipped'] += 1
            print(f'Larger than the mirror takes: {path}', flush=True)
            continue
        try:
            if present(base, sha256):
                counts['present'] += 1
                continue
            upload(base, sha256, path, token.get())
            counts['uploaded'] += 1
            print(f'Mirrored {sha256} from {path}', flush=True)
        except urllib.error.HTTPError as error:  # It answered: the next input may still go.
            error.close()
            counts['failed'] += 1
            warn(f'Not mirrored: {path}: {error}')
        except (urllib.error.URLError, OSError) as error:
            # No answer at all: every other input would wait out its own timeout too, so stop here.
            counts['failed'] += 1
            warn(f'The mirror is unreachable, nothing more uploaded: {path}: {error}')
            break
        except Exception as error:  # A cache that missed one upload is still a cache.
            counts['failed'] += 1
            warn(f'Not mirrored: {path}: {error}')
    return counts


def main(arguments=None, environ=os.environ):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--pins', type=Path, action='append', help='A pin file, repeatable (default: templates/**/*.json)')
    parser.add_argument('directories', type=Path, nargs='+')
    args = parser.parse_args(arguments)
    base = environ.get('HERMITBOX_INPUT_MIRROR', archive_retry.INPUT_MIRROR).rstrip('/')
    if not base:
        print('The input mirror is turned off; nothing to upload', flush=True)
        return 0
    token = Token(environ)
    if not token.available():
        warn('No OIDC token in this job (it needs id-token: write); nothing uploaded')
        return 0
    pins = pinned(args.pins or sorted((REPOSITORY / 'templates').glob('**/*.json')))
    counts = mirror(args.directories, pins, base, token)
    print('Input mirror: ' + ', '.join(f'{count} {name}' for name, count in counts.items()), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
