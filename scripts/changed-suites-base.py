#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Find the last green main push commit for one workflow so path-scoped main runs have zero gaps.

Given a workflow file (such as `ci.yml`), queries GitHub Actions for recent completed push runs
on `main` of this repository and selects the newest successful run whose `head_sha` is an ancestor
of `HEAD^1`. Intermediate cancelled or failed commits therefore remain inside the diff range.
Returns an empty base on API failure or when no green ancestor exists, causing callers to run all
suites rather than risking a skipped change.
"""
import argparse
import json
import os
import subprocess
import sys


def is_ancestor(ancestor: str, descendant: str) -> bool:
    if not ancestor or not descendant:
        return False
    res = subprocess.run(
        ['git', 'merge-base', '--is-ancestor', ancestor, descendant],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return res.returncode == 0


def select_last_green_sha(
    runs: list[dict],
    repository: str,
    workflow_path: str,
    parent_sha: str,
    ancestor_check=is_ancestor,
) -> str:
    """Select the newest green main push head_sha strictly at or before parent_sha."""
    eligible = []
    for run in runs:
        if run.get('event') != 'push':
            continue
        if run.get('head_branch') != 'main':
            continue
        if run.get('status') != 'completed' or run.get('conclusion') != 'success':
            continue
        if run.get('path') != workflow_path:
            continue
        if (run.get('repository') or {}).get('full_name') != repository:
            continue
        if (run.get('head_repository') or {}).get('full_name') != repository:
            continue
        sha = run.get('head_sha') or ''
        if sha:
            eligible.append((int(run.get('id') or 0), sha))
    eligible.sort(key=lambda item: item[0], reverse=True)
    for _, sha in eligible:
        if ancestor_check(sha, parent_sha):
            return sha
    return ''


def fetch_runs(repository: str, workflow_file: str) -> list[dict]:
    res = subprocess.run(
        [
            'gh',
            'api',
            '--method',
            'GET',
            f'repos/{repository}/actions/workflows/{workflow_file}/runs',
            '-f',
            'branch=main',
            '-f',
            'event=push',
            '-f',
            'status=completed',
            '-f',
            'per_page=30',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if res.returncode != 0:
        return []
    try:
        payload = json.loads(res.stdout)
    except json.JSONDecodeError:
        return []
    return payload.get('workflow_runs') or []


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workflow', required=True, help='Workflow filename, e.g. ci.yml')
    parser.add_argument('--repository', default=os.environ.get('GITHUB_REPOSITORY', ''))
    parser.add_argument('--parent', default='HEAD^1')
    args = parser.parse_args()

    if not args.repository:
        return 0
    parent_res = subprocess.run(
        ['git', 'rev-parse', '--verify', '--quiet', args.parent],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    parent_sha = parent_res.stdout.strip()
    if parent_res.returncode != 0 or not parent_sha:
        return 0

    runs = fetch_runs(args.repository, args.workflow)
    workflow_path = f'.github/workflows/{args.workflow}'
    sha = select_last_green_sha(runs, args.repository, workflow_path, parent_sha)
    if sha:
        sys.stdout.write(sha + '\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
