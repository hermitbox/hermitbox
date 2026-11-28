#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Prepare pinned build/filesystem tools for the hosted kernel experiment.

This private fixture installation requires no host package changes. It does not install the
product, build a kernel or prepare the production VM bundle. Every archive is verified before
extraction; complete packaged licences remain beside the separate tools.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tarfile

from inventory import ROOT, acquire
import archive_retry


def prefetch_monitor_inputs(cache, inputs):
    """Verify the monitor's pinned inputs early, while the build tools are being prepared."""
    for item in (inputs['sdk'], inputs['glibc'], *inputs['buildFiles'].values(), *inputs['notices'].values()):
        try:
            acquire(item['url'], item['bytes'], item['sha256'], cache=cache, mirrors=item.get('mirrors', ()))
        except archive_retry.NETWORK_ERRORS as error:
            if not archive_retry.transient(error) or (cache / (item['sha256'] + '.archive')).exists():
                raise
            # The required monitor build can acquire missing inputs later. Avoid another retry
            # budget for each of the remaining inputs when their shared origin is unavailable.
            print(f'Deferring monitor input downloads after {item["url"]}: {error}', file=sys.stderr, flush=True)
            return


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--cache', type=Path, required=True)
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=False, mode=0o700)
    inputs = json.loads((ROOT / 'spike-inputs.json').read_text())
    for name, item in inputs.items():
        digest = acquire(item['url'], item['bytes'], item['sha256'], cache=args.cache, mirrors=item.get('mirrors', ()))
        archive = args.cache / (digest + '.archive')
        destination = args.root / name
        destination.mkdir()
        if name == 'go':
            with tarfile.open(archive) as source:
                source.extractall(destination, filter='data')
        elif name in {'erofs', 'zstd'}:
            subprocess.run(['dpkg-deb', '--extract', str(archive), str(destination)], check=True)
        else:
            raise ValueError('Unknown pinned experiment tool')
        print(json.dumps({'tool': name, **item, 'verifiedSha256': digest}), flush=True)
    prefetch_monitor_inputs(args.cache, json.loads((ROOT / 'monitor-inputs.json').read_text()))


if __name__ == '__main__':
    main()
