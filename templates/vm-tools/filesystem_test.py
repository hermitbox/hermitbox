# SPDX-License-Identifier: AGPL-3.0-only
"""Check the VM filesystem source catalog when Alpine's aports hosts are unavailable."""
from contextlib import redirect_stdout
from http import HTTPStatus
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import filesystem


class FilesystemSources(unittest.TestCase):
    def test_aports_outage_uses_the_same_commit_path_and_digest(self):
        catalog = json.loads((filesystem.ROOT / 'filesystem-inputs.json').read_text())
        cache = Path('cache')
        for item in [*catalog['sources'], *catalog['bootstrapSources'], *catalog['recipes']]:
            origin = urlsplit(item['url'])
            if origin.hostname != 'git.alpinelinux.org':
                continue
            with self.subTest(origin=item['origin'], file=item['name']):
                commit, = parse_qs(origin.query)['id']
                self.assertRegex(commit, r'^[0-9a-f]{40}$')
                path = origin.path.removeprefix('/aports/plain/')
                mirror = f'https://raw.githubusercontent.com/alpinelinux/aports/{commit}/{path}'

                def download(address, size, digest, *, cache):
                    if address == item['url']:
                        raise HTTPError(address, HTTPStatus.FORBIDDEN, 'Forbidden', None, None)
                    if urlsplit(address).hostname == 'gitlab.alpinelinux.org':
                        raise TimeoutError('Alpine GitLab mirror timed out')
                    self.assertEqual((address, size, digest), (mirror, item['bytes'], item['sha256']))
                    return digest

                with redirect_stdout(io.StringIO()), patch.object(filesystem, 'acquire', side_effect=download):
                    self.assertEqual(filesystem.local(item, cache), cache / (item['sha256'] + '.archive'))
