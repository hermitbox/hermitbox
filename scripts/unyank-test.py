#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Tests for scripts/unyank.py: which versions count as yanked and where they move."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location(
    'unyank', ROOT / 'scripts' / 'unyank.py'
)
assert SPEC is not None and SPEC.loader is not None
unyank = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(unyank)


def entry(version: str, yanked: bool = False) -> dict[str, object]:
    return {'name': 'serde', 'vers': version, 'yanked': yanked}


class IndexPathTest(unittest.TestCase):
    def test_follows_the_sparse_index_layout(self) -> None:
        self.assertEqual(unyank.index_path('a'), '1/a')
        self.assertEqual(unyank.index_path('cc'), '2/cc')
        self.assertEqual(unyank.index_path('syn'), '3/s/syn')
        self.assertEqual(unyank.index_path('Serde'), 'se/rd/serde')


class ReplacementTest(unittest.TestCase):
    def test_moves_to_the_newest_unyanked_compatible_version(self) -> None:
        entries = [
            entry('1.0.228'),
            entry('1.0.229', yanked=True),
            entry('1.0.230'),
            entry('2.0.0'),
            entry('1.0.231-rc.1'),
        ]
        self.assertTrue(unyank.yanked('1.0.229', entries))
        self.assertFalse(unyank.yanked('1.0.228', entries))
        self.assertEqual(unyank.replacement('1.0.229', entries), '1.0.230')

    def test_falls_back_to_an_older_version_when_no_newer_one_exists(
        self,
    ) -> None:
        entries = [entry('0.2.15'), entry('0.2.16', yanked=True)]
        self.assertEqual(unyank.replacement('0.2.16', entries), '0.2.15')

    def test_stays_inside_the_caret_range(self) -> None:
        entries = [entry('0.2.16', yanked=True), entry('0.3.0')]
        self.assertIsNone(unyank.replacement('0.2.16', entries))
        entries = [entry('0.0.3', yanked=True), entry('0.0.4')]
        self.assertIsNone(unyank.replacement('0.0.3', entries))

    def test_compares_versions_as_numbers(self) -> None:
        entries = [
            entry('1.0.9'),
            entry('1.0.10'),
            entry('1.0.2', yanked=True),
        ]
        self.assertEqual(unyank.replacement('1.0.2', entries), '1.0.10')


class LockfilesTest(unittest.TestCase):
    def test_reads_registry_crates_and_skips_build_output(self) -> None:
        with tempfile.TemporaryDirectory(prefix='hermitbox-unyank-') as tmp:
            root = Path(tmp)
            lock = '\n'.join(
                [
                    'version = 4',
                    '',
                    '[[package]]',
                    'name = "serde"',
                    'version = "1.0.229"',
                    'source = "registry+https://github.com/'
                    'rust-lang/crates.io-index"',
                    '',
                    '[[package]]',
                    'name = "local"',
                    'version = "0.1.0"',
                    '',
                ]
            )
            (root / 'Cargo.lock').write_text(lock)
            (root / 'templates' / 'app').mkdir(parents=True)
            (root / 'templates' / 'app' / 'Cargo.lock').write_text(lock)
            (root / 'target' / 'x').mkdir(parents=True)
            (root / 'target' / 'x' / 'Cargo.lock').write_text(lock)
            found = unyank.lockfiles(root)
            self.assertEqual(
                [path.relative_to(root).as_posix() for path in found],
                ['Cargo.lock', 'templates/app/Cargo.lock'],
            )
            self.assertEqual(
                unyank.locked_crates(root / 'Cargo.lock'),
                {('serde', '1.0.229')},
            )


if __name__ == '__main__':
    unittest.main()
