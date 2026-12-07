#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Point pinned Debian archive addresses at snapshot.debian.org, which keeps every version.

Debian's own archive drops a version once a newer one replaces it, so a pin there stops
downloading at the next security update. This rewrites each pinned pool address in the given
JSON files, in place and byte for byte otherwise, to the same file in snapshot.debian.org's
archive at the moment it was first seen there, as snapshot's machine-readable interface reports.
A DSC and the files it lists share one moment, so every one of them stays beside the DSC (the
source export joins their names to its address). `--check` only lists the pins still on Debian's
own archive. It neither downloads nor verifies the pinned bytes (archive_inputs.py does).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import functools
import json
from pathlib import Path
import re
import sys
import urllib.parse
from archive_inputs import MIRRORS
import archive_retry

# snapshot.debian.org's machine-readable interface (its documentation, "API").
API = 'https://snapshot.debian.org/mr/'
ARCHIVES = [archive for archive in MIRRORS if 'snapshot' in archive]
POOL = re.compile('(' + '|'.join(re.escape(archive['prefix']) for archive in ARCHIVES) + r')(pool/[^"\s]+)')


def current(text):
    """Every Debian archive pool address in text that isn't pinned in a snapshot."""
    return [match[0] for match in POOL.finditer(text)]


def quoted(*segments):
    return '/'.join(urllib.parse.quote(segment, safe='') for segment in segments)


def api(path):
    return archive_retry.request(API + path, json.load)


@functools.cache
def binaries(package):
    return api(quoted('binary', package) + '/')['result']


@functools.cache
def sources(package):
    return api(quoted('package', package) + '/')['result']


@functools.cache
def fileinfo(source, version, binary=None, binary_version=None):
    files = ('binfiles', binary, binary_version) if binary else ('srcfiles',)
    return api(quoted('package', source, version, *files) + '?fileinfo=1')['fileinfo']


def unepoched(version):
    # Debian's pool file names drop a version's epoch (Debian Policy 10.1).
    return version.split(':', 1)[-1]


def listed(info, archive, directory):
    """{name: first moment in archive} of the files info lists in archive's directory."""
    seen = {}
    for files in info.values():
        for file in files:
            if (file['archive_name'], file['path']) == (archive, directory):
                seen[file['name']] = file['first_seen']
    return seen


def binary_moment(archive, directory, name):
    package, version, _ = name.removesuffix('.deb').split('_')
    for entry in binaries(package):
        if unepoched(entry['binary_version']) == version:
            seen = listed(fileinfo(entry['source'], entry['version'], package, entry['binary_version']), archive, directory)
            if name in seen:
                return {name: seen[name]}
    raise LookupError(f'snapshot.debian.org lists no {archive}{directory}/{name}')


def source_moments(archive, directory, names):
    """One moment per DSC among names, given to every file it lists: the last to arrive."""
    versions = {unepoched(entry['version']): entry['version'] for entry in sources(directory.rsplit('/', 1)[1])}
    moments = {}
    for dsc in sorted(name for name in names if name.endswith('.dsc')):
        version = versions.get(dsc.removesuffix('.dsc').split('_', 1)[1])
        seen = listed(fileinfo(directory.rsplit('/', 1)[1], version), archive, directory) if version else {}
        if dsc not in seen:
            raise LookupError(f'snapshot.debian.org lists no {archive}{directory}/{dsc}')
        moment = max(seen.values())
        for name in seen.keys() & names:
            if moments.setdefault(name, moment) != moment:
                raise ValueError(f'{name} belongs to two DSCs of different moments')
    if missing := names - moments.keys():
        raise LookupError(f'No pinned DSC in {archive}{directory} lists {sorted(missing)}')
    return moments


def snapshots(urls):
    """{pinned address: snapshot address} for Debian archive pool addresses."""
    groups, pinned = {}, {}
    for url in urls:
        archive = next(archive for archive in ARCHIVES if url.startswith(archive['prefix']))
        path = url.removeprefix(archive['prefix'])
        directory, name = ('/' + urllib.parse.unquote(path)).rsplit('/', 1)
        group = (archive['snapshot'], directory, name.endswith('.deb'))
        groups.setdefault(group, set()).add(name)
        pinned[group, name] = path
    def resolve(group):
        snapshot, directory, binary = group
        archive = snapshot.rstrip('/').rsplit('/', 1)[1]
        names = groups[group]
        if binary:
            return group, {k: v for name in names for k, v in binary_moment(archive, directory, name).items()}
        return group, source_moments(archive, directory, names)
    addresses = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for group, moments in pool.map(resolve, groups):
            snapshot = group[0]
            prefix = next(archive['prefix'] for archive in ARCHIVES if archive['snapshot'] == snapshot)
            for name in groups[group]:
                path = pinned[group, name]
                addresses[prefix + path] = f'{snapshot}{moments[name]}/{path}'
    return addresses


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='List pins still on Debian\'s own archive and fail if any')
    parser.add_argument('files', nargs='+', type=Path)
    options = parser.parse_args()
    texts = {path: path.read_text() for path in options.files}
    pins = sorted({url for text in texts.values() for url in current(text)})
    if options.check:
        print('\n'.join(pins))
        sys.exit(1 if pins else 0)
    addresses = snapshots(pins)
    for path, text in texts.items():
        for url in set(current(text)):
            text = text.replace(f'"{url}"', f'"{addresses[url]}"')
        if current(text):
            raise ValueError(f'{path}: a pin outside a JSON string was left on Debian\'s archive')
        path.write_text(text)
    print(json.dumps({'files': len(texts), 'pins': len(pins)}))


if __name__ == '__main__':
    main()
