#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Unit tests for scripts/check-release-nightly.py."""
import datetime
import importlib.util
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location(
    'check_release_nightly', Path(__file__).resolve().with_name('check-release-nightly.py')
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def make_run(
    run_id: int,
    sha: str,
    age_hours: float,
    conclusion: str = 'success',
    event: str = 'schedule',
    branch: str = 'main',
    repo: str = 'hermitbox/hermitbox',
):
    now = datetime.datetime(2026, 12, 3, 14, 0, 0, tzinfo=datetime.timezone.utc)
    when = (now - datetime.timedelta(hours=age_hours)).strftime('%Y-%m-%dT%H:%M:%SZ')
    return {
        'id': run_id,
        'path': '.github/workflows/nightly.yml',
        'head_sha': sha,
        'head_branch': branch,
        'event': event,
        'status': 'completed',
        'conclusion': conclusion,
        'updated_at': when,
        'repository': {'full_name': repo},
        'head_repository': {'full_name': repo},
    }


class CheckReleaseNightlyTest(unittest.TestCase):
    NOW = datetime.datetime(2026, 12, 3, 14, 0, 0, tzinfo=datetime.timezone.utc)

    def test_accepts_recent_green_ancestor(self):
        runs = [make_run(100, 'aaa', age_hours=6.0)]
        got = mod.find_recent_green_nightly(
            runs, 'hermitbox/hermitbox', 'bbb', self.NOW, ancestor_check=lambda a, _b: a == 'aaa'
        )
        self.assertIsNotNone(got)
        self.assertEqual(got['id'], 100)

    def test_rejects_stale_failed_or_non_ancestor_runs(self):
        runs = [
            make_run(101, 'aaa', age_hours=40.0),
            make_run(102, 'aaa', age_hours=2.0, conclusion='failure'),
            make_run(103, 'other', age_hours=1.0),
            make_run(104, 'aaa', age_hours=1.0, branch='feature'),
            make_run(105, 'aaa', age_hours=1.0, event='pull_request'),
        ]
        got = mod.find_recent_green_nightly(
            runs, 'hermitbox/hermitbox', 'bbb', self.NOW, ancestor_check=lambda a, _b: a == 'aaa'
        )
        self.assertIsNone(got)


if __name__ == '__main__':
    unittest.main()
