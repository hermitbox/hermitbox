#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Tests for scripts/nightly-version.py: compute rules, Dockerfile layer cache invariance, and Cargo lockfile checks."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'nightly-version.py'


def run_compute(
    cargo_toml: Path,
    sha: str,
    date_str: str = '20261208',
    run_number: int = 1,
    tags: list[str] | None = None,
    releases: list[dict[str, object]] | None = None,
) -> dict[str, str]:
    with tempfile.TemporaryDirectory(prefix='hermitbox-nightly-compute-') as tmp:
        tmp_dir = Path(tmp)
        args = [
            'python3',
            str(SCRIPT),
            'compute',
            '--cargo-toml',
            str(cargo_toml),
            '--sha',
            sha,
            '--date',
            date_str,
            '--run-number',
            str(run_number),
        ]
        if tags is not None:
            tags_path = tmp_dir / 'tags.txt'
            tags_path.write_text('\n'.join(tags) + ('\n' if tags else ''), encoding='utf-8')
            args.extend(['--tags-file', str(tags_path)])
        if releases is not None:
            releases_path = tmp_dir / 'releases.json'
            releases_path.write_text(json.dumps(releases), encoding='utf-8')
            args.extend(['--releases-json', str(releases_path)])
        proc = subprocess.run(args, check=True, capture_output=True, text=True)
        return dict(line.split('=', 1) for line in proc.stdout.strip().splitlines())


def normalize_for_docker(directory: Path) -> tuple[str, str]:
    """Run the exact awk normalization from Dockerfile's deps-manifests stage."""
    cargo_toml = subprocess.run(
        [
            'awk',
            '/^version = "/ { print "version = \\"0.0.0\\""; next } '
            '/^hermitbox-agent = / { sub(/, version = "[^"]+"/, ""); print; next } '
            '{ print }',
            str(directory / 'Cargo.toml'),
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    cargo_lock = subprocess.run(
        [
            'awk',
            '/^name = "(hermitboxd|hermitbox-agent)"$/ { pkg = 1; print; next } '
            'pkg && /^version = "/ { print "version = \\"0.0.0\\""; pkg = 0; next } '
            '{ pkg = 0; print }',
            str(directory / 'Cargo.lock'),
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return cargo_toml, cargo_lock


class NightlyVersionTest(unittest.TestCase):
    def test_compute_bumps_released_base_and_maintains_monotonic_sequence(self) -> None:
        with tempfile.TemporaryDirectory(prefix='hermitbox-nightly-cargo-') as tmp:
            cargo_toml = Path(tmp) / 'Cargo.toml'
            cargo_toml.write_text('[workspace.package]\nversion = "0.3.4"\n', encoding='utf-8')
            sha_a = 'a' * 40
            sha_b = 'b' * 40

            # When v0.3.4 already exists, nightly targets 0.3.5-nightly... so it sorts < 0.3.5 and > 0.3.4.
            out = run_compute(cargo_toml, sha_a, tags=['v0.3.4'], releases=[])
            self.assertEqual(
                out,
                {
                    'new': 'true',
                    'published': 'false',
                    'version': '0.3.5-nightly.20261208.1',
                    'python_version': '0.3.5.dev20261208000001',
                },
            )

            # When Cargo.toml already moved to an unreleased 0.3.5, target 0.3.5-nightly... directly.
            cargo_toml.write_text('[workspace.package]\nversion = "0.3.5"\n', encoding='utf-8')
            out_unreleased = run_compute(cargo_toml, sha_a, tags=['v0.3.4'], releases=[])
            self.assertEqual(out_unreleased['version'], '0.3.5-nightly.20261208.1')

            # Existing published nightlies on the same day advance the counter cleanly.
            out_next = run_compute(
                cargo_toml,
                sha_b,
                run_number=2,
                tags=['v0.3.4', 'v0.3.5-nightly.20261208.3'],
                releases=[
                    {
                        'tag_name': 'v0.3.5-nightly.20261208.3',
                        'prerelease': True,
                        'draft': False,
                        'target_commitish': sha_a,
                    }
                ],
            )
            self.assertEqual(out_next['version'], '0.3.5-nightly.20261208.4')
            self.assertEqual(out_next['python_version'], '0.3.5.dev20261208000004')

            # Re-running against the already-published sha reports new=false, published=true.
            out_dup = run_compute(
                cargo_toml,
                sha_a,
                tags=['v0.3.4', 'v0.3.5-nightly.20261208.3'],
                releases=[
                    {
                        'tag_name': 'v0.3.5-nightly.20261208.3',
                        'prerelease': True,
                        'draft': False,
                        'target_commitish': sha_a,
                    }
                ],
            )
            self.assertEqual(
                out_dup,
                {
                    'new': 'false',
                    'published': 'true',
                    'version': '0.3.5-nightly.20261208.3',
                    'python_version': '0.3.5.dev20261208000003',
                },
            )

            # Draft prereleases on github are ignored when checking published commits.
            out_draft = run_compute(
                cargo_toml,
                sha_a,
                tags=['v0.3.4'],
                releases=[
                    {
                        'tag_name': 'v0.3.5-nightly.20261208.9',
                        'prerelease': True,
                        'draft': True,
                        'target_commitish': sha_a,
                    }
                ],
            )
            self.assertEqual(out_draft['new'], 'true')
            self.assertEqual(out_draft['version'], '0.3.5-nightly.20261208.1')

    def test_stamp_preserves_docker_layer_cache_and_passes_locked_cargo_and_release_check(self) -> None:
        with tempfile.TemporaryDirectory(prefix='hermitbox-nightly-stamp-') as tmp:
            stage = Path(tmp) / 'repo'
            shutil.copytree(
                ROOT,
                stage,
                ignore=shutil.ignore_patterns('.git', 'target', 'node_modules', '.venv*', 'dist', 'site'),
            )
            if (ROOT / 'node_modules').exists():
                (stage / 'node_modules').symlink_to(ROOT / 'node_modules')

            before_docker = normalize_for_docker(stage)
            nightly = '0.3.5-nightly.20261208.7'
            subprocess.run(['python3', str(SCRIPT), 'stamp', nightly, '--root', str(stage)], check=True)
            after_docker = normalize_for_docker(stage)
            self.assertEqual(before_docker, after_docker)

            for args in [
                ['cargo', 'metadata', '--locked', '--no-deps', '--format-version', '1'],
                ['cargo', 'metadata', '--locked', '--no-deps', '--manifest-path', 'vm-image/Cargo.toml', '--format-version', '1'],
                ['cargo', 'metadata', '--locked', '--no-deps', '--manifest-path', 'sdk/rust/Cargo.toml', '--format-version', '1'],
            ]:
                subprocess.run(args, cwd=stage, check=True, stdout=subprocess.DEVNULL)

            # Verify release.ts check passes when git lists the lockfiles inside the stamped copy.
            subprocess.run(['git', 'init', '-q'], cwd=stage, check=True)
            subprocess.run(['git', 'add', 'Cargo.lock', 'vm-image/Cargo.lock', 'sdk/rust/Cargo.lock'], cwd=stage, check=True)
            subprocess.run(['bun', 'control/tools/release.ts', 'check'], cwd=stage, check=True)

            openapi = json.loads((stage / 'agent' / 'openapi.json').read_text(encoding='utf-8'))
            self.assertEqual(openapi['info']['version'], nightly)
            self.assertIn(f'"version": "{nightly}"', (stage / 'bun.lock').read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
