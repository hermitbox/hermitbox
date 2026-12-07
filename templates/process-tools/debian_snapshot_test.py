# SPDX-License-Identifier: AGPL-3.0-only
"""Every committed Debian pin is a snapshot address, and snapshot.debian.org itself gives it.

The first test reads the repository's tracked files; the second asks snapshot.debian.org's real
interface for a DSC set and a binary the desktop component pins.
"""
import json
from pathlib import Path
import subprocess
import unittest
import debian_snapshot
from archive_inputs import REPO, ROOT


class DebianSnapshotPins(unittest.TestCase):
    def test_no_tracked_file_pins_debian_s_own_archive(self):
        tracked = subprocess.run(['git', '-C', str(REPO), 'ls-files', '-z'], check=True,
                                 capture_output=True).stdout.decode().split('\0')
        pinned = {}
        for name in filter(None, tracked):
            path = REPO / name
            if path.is_file() and not path.is_symlink():
                try:
                    text = path.read_text()
                except UnicodeDecodeError:
                    continue
                if found := debian_snapshot.current(text):
                    pinned[name] = found[:3]
        self.assertEqual(pinned, {}, 'run templates/process-tools/debian_snapshot.py on these files')

    def test_snapshot_gives_the_committed_addresses(self):
        binaries = json.loads((ROOT / 'desktop-full.lock.json').read_text())
        sources = json.loads((ROOT / 'desktop-full-sources.lock.json').read_text())
        chromium = [item for item in binaries if item['package'] == 'chromium']
        identity = (chromium[0]['sourcePackage'], chromium[0]['sourceVersion'])
        set_ = [item for item in sources if (item['sourcePackage'], item['sourceVersion']) == identity]
        self.assertTrue(any(item['url'].endswith('.dsc') for item in set_))
        committed = {item['url'] for item in chromium + set_}
        snapshot = next(a for a in debian_snapshot.ARCHIVES if all(u.startswith(a['snapshot']) for u in committed))
        current = {snapshot['prefix'] + url.removeprefix(snapshot['snapshot']).split('/', 1)[1]: url
                   for url in committed}
        self.assertEqual(debian_snapshot.snapshots(current), current)


if __name__ == '__main__':
    unittest.main()
