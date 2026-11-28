# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise acquisition in the early tools phase and consumption when the publisher is offline."""
import hashlib
from http import HTTPStatus
import io
import json
from pathlib import Path
import sys
import tarfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from archive_retry_test import ArchiveFixture
import monitor_prepare
import monitor_sources
import prepare


def sdk_archive():
    files = {
        'relocate-sdk.sh': b'#!/bin/sh\nexit 0\n',
        'bin/x86_64-buildroot-linux-gnu-gcc': (
            b'#!/bin/sh\ncase "$1" in\n'
            b'  --version) echo fixture-gcc;;\n'
            b'  -print-sysroot) echo "${0%/*}/../sysroot";;\n'
            b'  *) exit 1;;\nesac\n'
        ),
        'share/buildroot/sdk-relocs': b'bin/x86_64-buildroot-linux-gnu-gcc\n',
        'sysroot/usr/lib/libc.a': b'fixture static library',
    }
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w') as archive:
        for name, body in files.items():
            entry = tarfile.TarInfo('sdk/' + name)
            entry.size = len(body)
            entry.mode = 0o755 if name.startswith('bin/') or name.endswith('.sh') else 0o644
            archive.addfile(entry, io.BytesIO(body))
    return data.getvalue()


class MonitorAcquisitionTests(ArchiveFixture):
    def setUp(self):
        super().setUp()
        self.tools = self.root / 'tools'
        self.cache = self.root / 'archives'
        self.sdk = self.root / 'compiler'
        self.payloads = {'sdk': sdk_archive(), 'libc': b'libc sources',
                         'config': b'pinned defconfig', 'notice': b'compiler exception'}
        self.inputs = {
            name: {'url': self.https + '/' + name, 'bytes': len(body),
                   'sha256': hashlib.sha256(body).hexdigest()}
            for name, body in self.payloads.items()
        }
        for name, body in self.payloads.items():
            self.server.script['/' + name] = [body]
        catalog = {'sdk': {**self.inputs['sdk'], 'name': 'sdk'}, 'glibc': self.inputs['libc'],
                   'buildFiles': {'defconfig': self.inputs['config']},
                   'notices': {'COPYING.RUNTIME': self.inputs['notice']}}
        (self.root / 'monitor-inputs.json').write_text(json.dumps(catalog))
        (self.root / 'spike-inputs.json').write_text('{}')
        for module in (prepare, monitor_prepare):
            override = patch.object(module, 'ROOT', self.root)
            override.start()
            self.addCleanup(override.stop)

    def acquire_early(self):
        with patch.object(sys, 'argv', ['prepare.py', '--root', str(self.tools), '--cache', str(self.cache)]):
            prepare.main()

    def use_sdk(self):
        monitor_prepare.prepare(self.sdk, self.cache)
        receipt = json.loads((self.sdk / 'sdk.json').read_text())
        self.assertEqual(receipt['sdk']['sha256'], self.inputs['sdk']['sha256'])

    def test_a_fresh_tools_directory_rechecks_restored_archive_bytes(self):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode='w') as source:
            version = b'go1.26.0\n'
            entry = tarfile.TarInfo('go/VERSION')
            entry.size = len(version)
            source.addfile(entry, io.BytesIO(version))
        payload = data.getvalue()
        go = {'url': self.https + '/go', 'bytes': len(payload),
              'sha256': hashlib.sha256(payload).hexdigest()}
        (self.root / 'spike-inputs.json').write_text(json.dumps({'go': go}))
        self.server.script['/go'] = [payload]
        cache = self.root / 'restored-archives'

        def build(directory):
            with patch.object(sys, 'argv', ['prepare.py', '--root', str(directory), '--cache', str(cache)]):
                prepare.main()

        build(self.root / 'first-run')
        self.assertIn('/go', self.paths())
        self.server.requests.clear()
        build(self.root / 'second-run')
        self.assertEqual(self.paths(), [])
        self.assertEqual((self.root / 'second-run/go/go/VERSION').read_bytes(), version)
        archive = cache / (go['sha256'] + '.archive')
        archive.write_bytes(b'?' + payload[1:])
        with self.assertRaisesRegex(ValueError, 'digest'):
            build(self.root / 'third-run')
        self.assertEqual(self.paths(), [])

    def test_native_monitor_uses_verified_early_inputs_during_a_later_outage(self):
        self.acquire_early()
        for name in self.payloads:
            self.server.script['/' + name] = [HTTPStatus.SERVICE_UNAVAILABLE]
        self.server.requests.clear()
        self.use_sdk()
        for name in ('libc', 'config', 'notice'):
            path = self.root / 'sources' / name
            monitor_sources.download(self.inputs[name], self.cache, path)
            self.assertEqual(path.read_bytes(), self.payloads[name])
        self.assertEqual(self.paths(), [])

    def test_native_monitor_retries_sdk_at_use_after_an_early_outage(self):
        self.server.script['/sdk'] = [HTTPStatus.SERVICE_UNAVAILABLE]
        self.acquire_early()
        self.server.script['/sdk'] = [self.payloads['sdk']]
        self.server.requests.clear()
        self.use_sdk()
        self.assertEqual(self.paths(), ['/sdk'])

    def test_native_monitor_refuses_changed_cache_bytes_before_relocation(self):
        self.acquire_early()
        self.cache.mkdir(exist_ok=True)
        digest = self.inputs['sdk']['sha256']
        (self.cache / (digest + '.archive')).write_bytes(b'x' * len(self.payloads['sdk']))
        with self.assertRaisesRegex(ValueError, 'committed archive digest'):
            monitor_prepare.prepare(self.sdk, self.cache)
        self.assertFalse(self.sdk.exists())
