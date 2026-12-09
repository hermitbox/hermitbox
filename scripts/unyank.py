#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Move every Cargo.lock in the repository off crate versions crates.io yanked.

`cargo deny --locked check` refuses a yanked crate, so a yank turns CI red on a
lockfile line no change touched. This finds each locked registry crate whose
version is yanked, in every lockfile (templates and the SDK included), and
moves it to the newest version that is not yanked and that the same
requirement accepts, with `cargo update --precise`. A template nested inside
the workspace's directory is updated in a copy of its own directory, since
cargo can't run there, and its lockfile copied back.

It is not for upgrading dependencies in general: only a yanked version moves.

    python3 scripts/unyank.py           # move every yanked crate
    python3 scripts/unyank.py --check   # list them and exit 1 if any
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
# crates.io's sparse index, as documented in the Cargo book's "Registry Index".
INDEX = 'https://index.crates.io'
REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index'
SKIP_DIRS = {'target', 'node_modules', '.git'}


def lockfiles(root: Path) -> list[Path]:
    found = []
    for path in root.rglob('Cargo.lock'):
        if SKIP_DIRS.intersection(path.relative_to(root).parts):
            continue
        found.append(path)
    return sorted(found)


def locked_crates(lockfile: Path) -> set[tuple[str, str]]:
    data = tomllib.loads(lockfile.read_text())
    return {
        (package['name'], package['version'])
        for package in data.get('package', [])
        if package.get('source') == REGISTRY
    }


def index_path(name: str) -> str:
    lower = name.lower()
    if len(lower) <= 2:
        return f'{len(lower)}/{lower}'
    if len(lower) == 3:
        return f'3/{lower[0]}/{lower}'
    return f'{lower[0:2]}/{lower[2:4]}/{lower}'


def fetch_index(name: str) -> list[dict[str, object]]:
    url = f'{INDEX}/{index_path(name)}'
    with urllib.request.urlopen(url, timeout=30) as response:
        body = response.read().decode()
    return [json.loads(line) for line in body.splitlines() if line.strip()]


def parse_version(text: str) -> tuple[tuple[int, int, int], str]:
    core, _, pre = text.partition('-')
    core = core.partition('+')[0]
    major, minor, patch = (int(part) for part in core.split('.'))
    return (major, minor, patch), pre


def compatible(current: str, candidate: str) -> bool:
    """True when a caret requirement on `current` accepts `candidate`."""
    (major, minor, patch), _ = parse_version(current)
    (c_major, c_minor, c_patch), c_pre = parse_version(candidate)
    if c_pre:
        return False
    if major != c_major:
        return False
    if major == 0 and minor != c_minor:
        return False
    if major == 0 and minor == 0 and patch != c_patch:
        return False
    return True


def replacement(current: str, entries: list[dict[str, object]]) -> str | None:
    """The newest unyanked version a requirement on `current` accepts."""
    choices = [
        str(entry['vers'])
        for entry in entries
        if not entry.get('yanked')
        and compatible(current, str(entry['vers']))
    ]
    if not choices:
        return None
    return max(choices, key=lambda version: parse_version(version)[0])


def yanked(
    current: str, entries: list[dict[str, object]]
) -> bool:
    return any(
        str(entry['vers']) == current and bool(entry.get('yanked'))
        for entry in entries
    )


def cargo_update(project: Path, name: str, old: str, new: str) -> None:
    subprocess.run(
        [
            'cargo',
            'update',
            '--manifest-path',
            str(project / 'Cargo.toml'),
            '--package',
            f'{name}@{old}',
            '--precise',
            new,
        ],
        check=True,
    )


def move(project: Path, name: str, old: str, new: str) -> None:
    try:
        cargo_update(project, name, old, new)
        return
    except subprocess.CalledProcessError:
        pass
    # A template nested in the workspace's directory: cargo refuses to run
    # there, so update a copy of it on its own.
    with tempfile.TemporaryDirectory(prefix='hermitbox-unyank-') as tmp:
        copy = Path(tmp) / project.name
        shutil.copytree(
            project,
            copy,
            ignore=shutil.ignore_patterns('target'),
        )
        cargo_update(copy, name, old, new)
        shutil.copyfile(copy / 'Cargo.lock', project / 'Cargo.lock')


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        '--check',
        action='store_true',
        help='list yanked crates and exit 1 if any, changing nothing',
    )
    parser.add_argument('--root', type=Path, default=ROOT)
    args = parser.parse_args()
    root = args.root.resolve()

    locks = {path: locked_crates(path) for path in lockfiles(root)}
    names = sorted({name for crates in locks.values() for name, _ in crates})
    with ThreadPoolExecutor(max_workers=16) as pool:
        index = dict(zip(names, pool.map(fetch_index, names)))

    found = 0
    for lockfile, crates in locks.items():
        for name, version in sorted(crates):
            if not yanked(version, index[name]):
                continue
            found += 1
            new = replacement(version, index[name])
            where = lockfile.relative_to(root)
            if new is None:
                print(f'{where}: {name} {version} is yanked, nothing to move to')
                continue
            print(f'{where}: {name} {version} is yanked -> {new}')
            if args.check:
                continue
            # Moving one crate can move another pinned to it (serde and
            # serde_core), so read the lockfile again first.
            if (name, version) in locked_crates(lockfile):
                move(lockfile.parent, name, version, new)

    if found == 0:
        print(f'no yanked crates in {len(locks)} lockfiles')
    return 1 if args.check and found else 0


if __name__ == '__main__':
    sys.exit(main())
