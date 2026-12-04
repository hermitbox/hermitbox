#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Verify that main has a recent completed green Nightly full run before releasing.

Per-change CI runs core E2E, trimmed distros, and skips gVisor unless its files change; the full
30-stack, 19-coding-agent, gVisor, cloud-init, and 13-distro matrix runs in `.github/workflows/nightly.yml`.
Before publishing a release, this gate requires a successful Nightly run on `main` within the last
36 hours whose commit is an ancestor of the commit being released.
"""
import argparse
import datetime
import json
import os
import subprocess
import sys


def parse_iso(value: str) -> datetime.datetime:
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))


def is_ancestor(ancestor: str, descendant: str) -> bool:
    if not ancestor or not descendant:
        return False
    res = subprocess.run(
        ['git', 'merge-base', '--is-ancestor', ancestor, descendant],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return res.returncode == 0


def find_recent_green_nightly(
    runs: list[dict],
    repository: str,
    target_sha: str,
    now: datetime.datetime,
    max_age_hours: float = 36.0,
    ancestor_check=is_ancestor,
) -> dict | None:
    cutoff = now - datetime.timedelta(hours=max_age_hours)
    eligible = []
    for run in runs:
        if run.get('path') != '.github/workflows/nightly.yml':
            continue
        if run.get('head_branch') != 'main':
            continue
        if run.get('event') not in ('schedule', 'workflow_dispatch'):
            continue
        if run.get('status') != 'completed' or run.get('conclusion') != 'success':
            continue
        if (run.get('repository') or {}).get('full_name') != repository:
            continue
        if (run.get('head_repository') or {}).get('full_name') != repository:
            continue
        timestamp = run.get('updated_at') or run.get('created_at')
        sha = run.get('head_sha') or ''
        if not timestamp or not sha:
            continue
        finished = parse_iso(timestamp)
        if finished < cutoff:
            continue
        eligible.append((int(run.get('id') or 0), finished, sha, run))
    eligible.sort(key=lambda item: item[0], reverse=True)
    for _, _, sha, run in eligible:
        if ancestor_check(sha, target_sha):
            return run
    return None


def fetch_nightly_runs(repository: str) -> list[dict]:
    res = subprocess.run(
        [
            'gh',
            'api',
            '--method',
            'GET',
            f'repos/{repository}/actions/workflows/nightly.yml/runs',
            '-f',
            'branch=main',
            '-f',
            'status=completed',
            '-f',
            'per_page=20',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if res.returncode != 0:
        sys.stderr.write(f'Failed to query nightly.yml runs: {res.stderr}\n')
        return []
    return (json.loads(res.stdout).get('workflow_runs')) or []


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sha', required=True, help='Release target commit SHA')
    parser.add_argument('--repository', default=os.environ.get('GITHUB_REPOSITORY', ''))
    parser.add_argument('--max-age-hours', type=float, default=36.0)
    args = parser.parse_args()

    if not args.repository:
        sys.stderr.write('GITHUB_REPOSITORY is required\n')
        return 1
    runs = fetch_nightly_runs(args.repository)
    now = datetime.datetime.now(datetime.timezone.utc)
    found = find_recent_green_nightly(
        runs, args.repository, args.sha, now, max_age_hours=args.max_age_hours
    )
    if not found:
        sys.stderr.write(
            f'Refusing release of {args.sha[:12]}: no green Nightly full run on main '
            f'within the last {args.max_age_hours:g} hours. Dispatch Nightly on main first.\n'
        )
        return 1
    print(
        f'Verified green Nightly full run {found["id"]} on {found["head_sha"][:12]} '
        f'(completed {found.get("updated_at")})',
        flush=True,
    )
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
