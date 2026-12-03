#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Unit tests for scripts/changed-suites-base.py."""
import importlib.util
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location(
    'changed_suites_base', Path(__file__).resolve().with_name('changed-suites-base.py')
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def make_run(
    run_id: int,
    sha: str,
    conclusion: str = 'success',
    event: str = 'push',
    branch: str = 'main',
    path: str = '.github/workflows/ci.yml',
    repo: str = 'hermitbox/hermitbox',
    head_repo: str = 'hermitbox/hermitbox',
):
    return {
        'id': run_id,
        'head_sha': sha,
        'status': 'completed',
        'conclusion': conclusion,
        'event': event,
        'head_branch': branch,
        'path': path,
        'repository': {'full_name': repo},
        'head_repository': {'full_name': head_repo},
    }


class ChangedSuitesBaseTest(unittest.TestCase):
    def test_skips_cancelled_and_failed_intermediate_runs(self):
        ancestors = {'c1', 'c2'}
        runs = [
            make_run(10, 'c1', conclusion='success'),
            make_run(11, 'c2', conclusion='cancelled'),
            make_run(12, 'c2', conclusion='failure'),
            # Non-ancestor (e.g. HEAD itself on rerun) must be skipped.
            make_run(13, 'c3', conclusion='success'),
        ]
        got = mod.select_last_green_sha(
            runs,
            'hermitbox/hermitbox',
            '.github/workflows/ci.yml',
            'c2',
            ancestor_check=lambda a, _b: a in ancestors,
        )
        self.assertEqual(got, 'c1')

    def test_ignores_untrusted_events_forks_and_other_workflows(self):
        ancestors = {'c1', 'c2'}
        runs = [
            make_run(10, 'c1', conclusion='success'),
            make_run(11, 'c2', event='workflow_dispatch'),
            make_run(12, 'c2', head_repo='fork/hermitbox'),
            make_run(13, 'c2', path='.github/workflows/any-host.yml'),
        ]
        got = mod.select_last_green_sha(
            runs,
            'hermitbox/hermitbox',
            '.github/workflows/ci.yml',
            'c2',
            ancestor_check=lambda a, _b: a in ancestors,
        )
        self.assertEqual(got, 'c1')

    def test_returns_empty_when_no_green_ancestor(self):
        runs = [make_run(10, 'c1', conclusion='failure')]
        got = mod.select_last_green_sha(
            runs,
            'hermitbox/hermitbox',
            '.github/workflows/ci.yml',
            'c2',
            ancestor_check=lambda _a, _b: True,
        )
        self.assertEqual(got, '')


if __name__ == '__main__':
    unittest.main()
