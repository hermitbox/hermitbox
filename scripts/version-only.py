#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Whether a change does nothing but raise the release version, read from its content.

A change is version-only when Cargo.toml's `[workspace.package]` version moves (release.yml's
definition of a release: it differs from the parent's) and every line it changes is one of the
version fields below moving to that same version: a file it touches that isn't one of their files,
a field moving anywhere else, or any other edit to one of their files, and it is not. The required
fields must all say the new version afterwards, so a release that leaves one behind (what only the
suites a version-only change skips would see) is not version-only either. An optional field may stay
where it was, but if its file changes, it changes to the new version alone.

What this decides is CI's: a version-only change runs the release's builds and checks and skips the
acceptance suites (scripts/changed-suites.sh, .github/actions/changed-suites). It is not
release.yml's test of whether a commit is a release, which stays its own.

    python3 scripts/version-only.py BASE HEAD   # version-only=true|false and version=, also to $GITHUB_OUTPUT
    python3 scripts/version-only.py --fields    # the fields, as JSON

Any answer it can't read whole (a git failure, a file that isn't UTF-8) is version-only=false, and
the reason goes to stderr.
"""

import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass


@dataclass(frozen=True)
class Field:
    path: str
    # One group: the version, or its major.minor (`minor`), as the file spells it.
    pattern: str
    form: str = 'version'
    required: bool = True


def _lock(path: str) -> list[Field]:
    return [Field(path, rf'^name = "{name}"\nversion = "([^"\n]*)"$') for name in ('hermitboxd', 'hermitbox-agent')]


# The SDKs' release assets, as the docs and the SDK READMEs install them: the tag, then the file.
SDK_TAG = r'releases/download/v([0-9][0-9A-Za-z.+-]*[0-9A-Za-z])/hermitbox-[0-9]'
SDK_FILE = r'releases/download/v[^/\s]*/hermitbox-([0-9][0-9A-Za-z.+-]*[0-9A-Za-z])(?:\.tgz|-py3-none-any\.whl)'


def _sdk(path: str) -> list[Field]:
    return [Field(path, SDK_TAG), Field(path, SDK_FILE)]


# The release image's tag, as the deploy templates and docs name it.
IMAGE = r'ghcr\.io/hermitbox/hermitbox:([0-9][0-9A-Za-z.+-]*[0-9A-Za-z])'

FIELDS = [
    Field('Cargo.toml', r'^\[workspace\.package\]\nversion = "([^"\n]*)"$'),
    Field('Cargo.toml', r'^hermitbox-agent = \{ path = "agent", version = "([^"\n]*)"', 'minor'),
    *_lock('Cargo.lock'),
    *_lock('vm-image/Cargo.lock'),
    Field('sdk/typescript/package.json', r'^  "version": "([^"\n]*)",$'),
    Field('sdk/python/pyproject.toml', r'^\[project\]\nname = "hermitbox"\nversion = "([^"\n]*)"$'),
    Field('sdk/rust/Cargo.toml', r'^\[package\]\nname = "hermitbox"\nversion = "([^"\n]*)"$'),
    Field('sdk/rust/Cargo.lock', r'^name = "hermitbox"\nversion = "([^"\n]*)"$'),
    Field('control/src/generated/release.ts', r"^export const HERMITBOX_VERSION = '([^'\n]*)'$"),
    Field('docs/integrations/github-actions.md', r'^- uses: hermitbox/hermitbox/action@v([^\s]*)$'),
    # agent/tests/schema.rs writes it from the crate's version.
    Field('agent/openapi.json', r'^  "info": \{\n    "title": "hermitbox sandbox agent",\n    "version": "([^"\n]*)"\n  \}'),
    Field('docker-compose.yml', IMAGE),
    Field('deploy/platforms/coolify/compose.yaml', IMAGE),
    Field('deploy/platforms/fly/fly.toml', IMAGE),
    Field('deploy/platforms/koyeb/template.md', IMAGE),
    Field('deploy/platforms/railway/template.md', IMAGE),
    # Nothing reads these as the release: bun keeps a workspace's version in its lockfile without
    # checking it, and the docs name the image for a reader.
    Field('bun.lock', r'^    "sdk/typescript": \{\n      "name": "hermitbox",\n      "version": "([^"\n]*)",$', required=False),
    Field('docs/hosting/container.md', IMAGE, required=False),
    Field('docs/get-started/install.md', IMAGE, required=False),
    Field('docs/hosting/index.md', r'name the release image by version, `([^`\n]*)`', required=False),
    *_sdk('docs/get-started/quickstart.md'),
    *_sdk('docs/get-started/typescript.md'),
    *_sdk('docs/get-started/python.md'),
    *_sdk('sdk/typescript/README.md'),
    *_sdk('sdk/python/README.md'),
]

VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?')
REGULAR = '100644'


class NotVersionOnly(Exception):
    pass


def git(*args: str) -> bytes:
    result = subprocess.run(['git', *args], capture_output=True, check=False)
    if result.returncode != 0:
        raise NotVersionOnly(f"git {' '.join(args)}: {result.stderr.decode(errors='replace').strip()}")
    return result.stdout


def show(revision: str, path: str) -> str | None:
    """The file at a revision, or None when it has none."""
    if not git('ls-tree', '--name-only', revision, '--', path).strip():
        return None
    try:
        return git('show', f'{revision}:{path}').decode('utf-8')
    except UnicodeDecodeError as error:
        raise NotVersionOnly(f'{path} at {revision} is not UTF-8') from error


def expected(field: Field, version: str) -> str:
    return '.'.join(version.split('.')[:2]) if field.form == 'minor' else version


def put(pattern: str, text: str, value: str) -> str:
    """The text with every match of the pattern saying the value in its group."""

    def one(match: re.Match[str]) -> str:
        start, end = match.start(1) - match.start(0), match.end(1) - match.start(0)
        return match[0][:start] + value + match[0][end:]

    return re.sub(pattern, one, text, flags=re.M)


def workspace_version(revision: str) -> str | None:
    text = show(revision, 'Cargo.toml')
    match = re.search(FIELDS[0].pattern, text or '', re.M)
    return match[1] if match else None


def classify(base: str, head: str) -> str:
    """The new version when base..head is version-only; NotVersionOnly says why not."""
    entries = git('diff', '--raw', '--no-renames', '--no-abbrev', '-z', base, head).split(b'\0')
    changed: set[str] = set()
    # -z --raw: ":old new src dst status" then the path, each ended by a NUL.
    for meta, path in zip(entries[0::2], entries[1::2]):
        if not meta:
            break
        old_mode, new_mode, *_rest, status = meta.decode().lstrip(':').split(' ')
        name = path.decode('utf-8', errors='replace')
        if status != 'M' or old_mode != REGULAR or new_mode != REGULAR:
            raise NotVersionOnly(f'{name} is added, removed or changes its mode')
        changed.add(name)
    if not changed:
        raise NotVersionOnly('nothing changed')
    known = {field.path for field in FIELDS}
    if strays := sorted(changed - known):
        raise NotVersionOnly(f'{strays[0]} holds no version field')

    version, before = workspace_version(head), workspace_version(base)
    if not version or not VERSION.fullmatch(version):
        raise NotVersionOnly(f'Cargo.toml has no release version: {version!r}')
    if version == before:
        raise NotVersionOnly(f'Cargo.toml stays at {version}')

    for path in sorted(known):
        fields = [field for field in FIELDS if field.path == path]
        after = show(head, path)
        if after is None:
            if any(field.required for field in fields):
                raise NotVersionOnly(f'{path} is missing')
            continue
        moved = show(base, path) if path in changed else after
        for field in fields:
            found = [match[1] for match in re.finditer(field.pattern, after, re.M)]
            want = expected(field, version)
            if not found and field.required:
                raise NotVersionOnly(f'{path} has no version field matching {field.pattern!r}')
            if (field.required or path in changed) and any(value != want for value in found):
                raise NotVersionOnly(f'{path} says {sorted(set(found))}, not {want}')
            moved = put(field.pattern, moved or '', want)
        if path in changed and moved != after:
            raise NotVersionOnly(f'{path} changes more than its version')
    return version


def main(argv: list[str]) -> int:
    if argv == ['--fields']:
        print(json.dumps([field.__dict__ for field in FIELDS], indent=2))
        return 0
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        version = classify(*argv)
        lines = ['version-only=true', f'version={version}']
    except NotVersionOnly as reason:
        print(f'Not version-only: {reason}', file=sys.stderr)
        lines = ['version-only=false', 'version=']
    answer = ''.join(f'{line}\n' for line in lines)
    sys.stdout.write(answer)
    if output := os.environ.get('GITHUB_OUTPUT'):
        with open(output, 'a', encoding='utf-8') as stream:
            stream.write(answer)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
