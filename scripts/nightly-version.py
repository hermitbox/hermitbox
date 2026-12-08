#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Compute and stamp Hermitbox nightly pre-release SemVer and PEP 440 versions.

Supports release.yml's nightly channel without mutating tracked repository files on main:
- `compute` derives `<next_patch>-nightly.<YYYYMMDD>.<N>` (and `.dev<YYYYMMDD><N:06d>` for PyPI)
  from Cargo.toml's base version, existing tags, and published GitHub releases.
- `stamp` updates Cargo/SDK manifests, Cargo.lock files, bun.lock, generated/release.ts,
  agent/openapi.json, and docs/integrations/github-actions.md inside an ephemeral CI checkout
  while preserving Dockerfile's `deps-manifests` normalization layer verbatim.

Not for production version-only bumps (scripts/version-only.py) or crates.io publishing.
"""

from __future__ import annotations

import argparse
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys

SEMVER_CORE = re.compile(r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')
STABLE_TAG = re.compile(r'^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$')
NIGHTLY_VERSION = re.compile(
    r'^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-nightly\.(\d{8})\.([1-9]\d*)$'
)
SHA40 = re.compile(r'^[0-9a-f]{40}$')


def expected_python_version(version: str) -> str:
    match = NIGHTLY_VERSION.fullmatch(version)
    if not match:
        raise ValueError(f'Not a nightly version: {version}')
    base, date_str, run = match.groups()
    return f'{base}.dev{date_str}{run.zfill(6)}'


def read_workspace_base_version(cargo_toml: Path) -> str:
    text = cargo_toml.read_text(encoding='utf-8')
    match = re.search(r'^\[workspace\.package\]\nversion = "([^"\n]+)"$', text, re.MULTILINE)
    if not match:
        raise ValueError(f'Missing [workspace.package] version in {cargo_toml}')
    base = match.group(1)
    if not SEMVER_CORE.fullmatch(base):
        raise ValueError(f'Expected stable X.Y.Z base version in {cargo_toml}, got {base!r}')
    return base


def read_tags(repo_dir: Path, tags_file: Path | None) -> dict[str, str | None]:
    tag_commits: dict[str, str | None] = {}
    if tags_file is not None:
        for raw in tags_file.read_text(encoding='utf-8').splitlines():
            line = raw.strip()
            if not line:
                continue
            parts = line.split()
            tag_commits[parts[0]] = parts[1] if len(parts) > 1 else None
        return tag_commits
    proc = subprocess.run(
        [
            'git',
            '-C',
            str(repo_dir),
            'for-each-ref',
            '--format=%(refname:short) %(*objectname) %(objectname)',
            'refs/tags/v*',
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    for line in proc.stdout.splitlines():
        parts = line.split()
        if not parts:
            continue
        tag = parts[0]
        commit = parts[1] if len(parts) >= 3 and parts[1] else (parts[1] if len(parts) == 2 else None)
        if not commit and len(parts) >= 3:
            commit = parts[2]
        tag_commits[tag] = commit
    return tag_commits


def bump_next_patch(base: str, known_tags: set[str]) -> str:
    major, minor, patch = (int(part) for part in base.split('.'))
    while f'v{major}.{minor}.{patch}' in known_tags:
        patch += 1
    return f'{major}.{minor}.{patch}'


def parse_nightly_tuple(version: str) -> tuple[tuple[int, int, int], str, int]:
    match = NIGHTLY_VERSION.fullmatch(version)
    if not match:
        raise ValueError(f'Not a nightly version: {version}')
    base, date_str, seq = match.groups()
    core = tuple(int(p) for p in base.split('.'))
    return (core[0], core[1], core[2]), date_str, int(seq)


def compute(args: argparse.Namespace) -> dict[str, str]:
    sha = args.sha
    if not SHA40.fullmatch(sha):
        raise ValueError(f'--sha must be a 40-character lowercase hex commit id, got {sha!r}')
    date_str = args.date or datetime.now(UTC).strftime('%Y%m%d')
    if not re.fullmatch(r'\d{8}', date_str):
        raise ValueError(f'--date must be YYYYMMDD, got {date_str!r}')
    if args.run_number < 1:
        raise ValueError(f'--run-number must be >= 1, got {args.run_number}')

    cargo_toml = Path(args.cargo_toml)
    repo_dir = Path(args.repo_dir or cargo_toml.parent)
    base = read_workspace_base_version(cargo_toml)
    tag_commits = read_tags(repo_dir, Path(args.tags_file) if args.tags_file else None)

    releases: list[dict[str, object]] | None = None
    if args.releases_json:
        loaded = json.loads(Path(args.releases_json).read_text(encoding='utf-8'))
        if not isinstance(loaded, list):
            raise ValueError('--releases-json must contain a JSON array')
        releases = loaded

    known_tags = set(tag_commits.keys())
    existing_on_sha: list[str] = []
    if releases is not None:
        for entry in releases:
            if entry.get('draft'):
                continue
            tag = str(entry.get('tag_name', ''))
            if not tag:
                continue
            known_tags.add(tag)
            if not entry.get('prerelease'):
                continue
            tag_ver = tag[1:] if tag.startswith('v') else ''
            if not NIGHTLY_VERSION.fullmatch(tag_ver):
                continue
            if entry.get('target_commitish') == sha or tag_commits.get(tag) == sha:
                existing_on_sha.append(tag_ver)
    else:
        for tag, commit in tag_commits.items():
            tag_ver = tag[1:] if tag.startswith('v') else ''
            if NIGHTLY_VERSION.fullmatch(tag_ver) and commit == sha:
                existing_on_sha.append(tag_ver)

    if existing_on_sha:
        version = max(existing_on_sha, key=parse_nightly_tuple)
        return {
            'new': 'false',
            'published': 'true',
            'version': version,
            'python_version': expected_python_version(version),
        }

    target_base = bump_next_patch(base, known_tags)
    existing_seqs = [args.run_number - 1]
    pattern = re.compile(rf'^v{re.escape(target_base)}-nightly\.{re.escape(date_str)}\.([1-9]\d*)$')
    for tag in known_tags:
        match = pattern.fullmatch(tag)
        if match:
            existing_seqs.append(int(match.group(1)))
    seq = max(existing_seqs) + 1
    version = f'{target_base}-nightly.{date_str}.{seq}'
    return {
        'new': 'true',
        'published': 'false',
        'version': version,
        'python_version': expected_python_version(version),
    }


def sub_required(path: Path, pattern: str, replacement: str, count: int = 1, flags: int = re.MULTILINE) -> None:
    text = path.read_text(encoding='utf-8')
    updated, replaced = re.subn(pattern, replacement, text, count=count, flags=flags)
    if replaced == 0:
        raise ValueError(f'Pattern {pattern!r} matched nothing in {path}')
    path.write_text(updated, encoding='utf-8')


def stamp_lockfile_packages(path: Path, packages: tuple[str, ...], version: str) -> None:
    names = '|'.join(re.escape(name) for name in packages)
    pattern = rf'^(name = "(?:{names})"\nversion = ")[^"\n]*(")$'
    text = path.read_text(encoding='utf-8')
    updated, replaced = re.subn(pattern, rf'\g<1>{version}\g<2>', text, flags=re.MULTILINE)
    if replaced != len(packages):
        raise ValueError(
            f'Expected {len(packages)} lockfile entries ({", ".join(packages)}) in {path}, updated {replaced}'
        )
    path.write_text(updated, encoding='utf-8')


def stamp(args: argparse.Namespace) -> None:
    version: str = args.version
    py_version = expected_python_version(version)
    root = Path(args.root)

    sub_required(
        root / 'Cargo.toml',
        r'^(\[workspace\.package\]\nversion = ")[^"\n]*(")$',
        rf'\g<1>{version}\g<2>',
    )
    sub_required(
        root / 'Cargo.toml',
        r'^(hermitbox-agent = \{ path = "agent", version = ")[^"\n]*(", default-features = false \})$',
        rf'\g<1>={version}\g<2>',
    )
    stamp_lockfile_packages(root / 'Cargo.lock', ('hermitboxd', 'hermitbox-agent'), version)
    stamp_lockfile_packages(root / 'vm-image' / 'Cargo.lock', ('hermitboxd', 'hermitbox-agent'), version)
    sub_required(
        root / 'sdk' / 'rust' / 'Cargo.toml',
        r'^(\[package\]\nname = "hermitbox"\nversion = ")[^"\n]*(")$',
        rf'\g<1>{version}\g<2>',
    )
    stamp_lockfile_packages(root / 'sdk' / 'rust' / 'Cargo.lock', ('hermitbox',), version)
    sub_required(
        root / 'sdk' / 'typescript' / 'package.json',
        r'^(\{\n  "name": "hermitbox",\n  "version": ")[^"\n]*(",)$',
        rf'\g<1>{version}\g<2>',
    )
    sub_required(
        root / 'bun.lock',
        r'^(    "sdk/typescript": \{\n      "name": "hermitbox",\n      "version": ")[^"\n]*(",)$',
        rf'\g<1>{version}\g<2>',
    )
    sub_required(
        root / 'sdk' / 'python' / 'pyproject.toml',
        r'^(\[project\]\nname = "hermitbox"\nversion = ")[^"\n]*(")$',
        rf'\g<1>{py_version}\g<2>',
    )
    sub_required(
        root / 'control' / 'src' / 'generated' / 'release.ts',
        r"^(export const HERMITBOX_VERSION = ')[^'\n]*(')$",
        rf'\g<1>{version}\g<2>',
    )
    sub_required(
        root / 'agent' / 'openapi.json',
        r'^(  "info": \{\n    "title": "hermitbox sandbox agent",\n    "version": ")[^"\n]*("\n  \},)$',
        rf'\g<1>{version}\g<2>',
    )
    sub_required(
        root / 'docs' / 'integrations' / 'github-actions.md',
        r'^(- uses: hermitbox/hermitbox/action@v)\S+$',
        rf'\g<1>{version}',
    )


def main() -> None:
    parser = argparse.ArgumentParser(description='Compute or stamp Hermitbox nightly versions.')
    sub = parser.add_subparsers(dest='command', required=True)

    comp = sub.add_parser('compute', help='Compute the next nightly SemVer and PEP 440 versions')
    comp.add_argument('--cargo-toml', default='Cargo.toml')
    comp.add_argument('--repo-dir', default='')
    comp.add_argument('--sha', required=True)
    comp.add_argument('--date', default='')
    comp.add_argument('--run-number', type=int, default=int(os.environ.get('GITHUB_RUN_NUMBER', '1')))
    comp.add_argument('--tags-file', default='')
    comp.add_argument('--releases-json', default='')

    st = sub.add_parser('stamp', help='Stamp a nightly version into an ephemeral checkout')
    st.add_argument('version')
    st.add_argument('--root', default='.')

    args = parser.parse_args()
    if args.command == 'compute':
        outputs = compute(args)
        lines = [f'{key}={value}' for key, value in outputs.items()]
        github_output = os.environ.get('GITHUB_OUTPUT', '')
        if github_output:
            with Path(github_output).open('a', encoding='utf-8') as handle:
                handle.write('\n'.join(lines) + '\n')
        print('\n'.join(lines))
    elif args.command == 'stamp':
        stamp(args)


if __name__ == '__main__':
    main()
