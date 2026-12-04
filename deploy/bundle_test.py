#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Tests for deploy/bundle.py fast packing and --pack-from preview assembly."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('deploy_bundle', Path(__file__).resolve().with_name('bundle.py'))
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def _make_stage(root: Path, version: str = '0.2.11') -> Path:
    stage = root / 'stage'
    for sub in ('bin', 'lib', 'postgres/lib', 'licenses', 'agentos', 'control'):
        (stage / sub).mkdir(parents=True, exist_ok=True)
    for name in ('hermitboxd', 'hermitbox-agent', 'nft'):
        p = stage / 'bin' / name
        p.write_text('#!/bin/sh\necho ok\n', encoding='utf-8')
        p.chmod(0o755)
    wrapper = stage / 'bin/hermitbox'
    wrapper.write_text('#!/bin/sh\nexec "$(dirname "$0")/hermitbox.real" "$@"\n', encoding='utf-8')
    wrapper.chmod(0o755)
    old_real = stage / 'bin/hermitbox.real'
    old_real.write_text('#!/bin/sh\necho "hermitbox old"\n', encoding='utf-8')
    old_real.chmod(0o755)
    (stage / 'lib/placeholder.so').write_bytes(b'so')
    (stage / 'licenses/hermitbox.txt').write_text('AGPL-3.0-only\n', encoding='utf-8')
    (stage / 'bundle.json').write_text(
        json.dumps({'version': version, 'architecture': mod.MACHINE, 'postgres': {}, 'serviceUid': 100, 'serviceGid': 101}) + '\n',
        encoding='utf-8',
    )
    return stage


class BundleTest(unittest.TestCase):
    def test_pack_zeroes_ownership_refuses_symlinks_and_supports_python_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'tree'
            (src / 'bin').mkdir(parents=True)
            (src / 'bin/hello').write_text('hi\n', encoding='utf-8')
            (src / 'bin/hello').chmod(0o755)

            orig_which = mod.shutil.which
            try:
                out_default = root / 'default.tar.gz'
                mod.pack(src, out_default, compress_level=1)
                with tarfile.open(out_default, 'r:gz') as tf:
                    members = tf.getmembers()
                    names = [m.name for m in members]
                    self.assertEqual(names, ['bin', 'bin/hello'])
                    for m in members:
                        self.assertEqual((m.uid, m.gid, m.mtime, m.uname, m.gname), (0, 0, 0, '', ''))

                mod.shutil.which = lambda _name: None
                out_fallback = root / 'fallback.tar.gz'
                mod.pack(src, out_fallback, compress_level=6)
                with tarfile.open(out_fallback, 'r:gz') as tf:
                    self.assertEqual(tf.extractfile('bin/hello').read(), b'hi\n')
            finally:
                mod.shutil.which = orig_which

            (src / 'bin/link').symlink_to('hello')
            with self.assertRaises(RuntimeError):
                mod.pack(src, root / 'bad.tar.gz')

    def test_pack_from_stage_swaps_cli_writes_descriptors_and_builds_bootstrap(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage = _make_stage(root, version='0.2.11')
            new_cli = root / 'hermitbox'
            new_cli.write_text('#!/bin/sh\necho "hermitbox 0.2.11"\n', encoding='utf-8')
            new_cli.chmod(0o755)
            pt_desc = root / 'pt.json'
            pt_desc.write_text('{"url":"https://127.0.0.1:9877/pt.tar.gz"}\n', encoding='utf-8')
            vm_desc = root / 'vm.json'
            vm_desc.write_text('{"url":"https://127.0.0.1:9877/vm.tar.gz"}\n', encoding='utf-8')
            dest = root / 'out'

            mod.pack_from_stage(stage, dest, cli_bin=new_cli, process_tools=pt_desc, vm_bundle=vm_desc)

            bundle_tar = dest / f'hermitbox-bundle-linux-{mod.RELEASE}.tar.gz'
            bootstrap_tar = dest / f'hermitbox-bootstrap-linux-{mod.RELEASE}.tar.gz'
            self.assertTrue(bundle_tar.is_file())
            self.assertTrue(bootstrap_tar.is_file())
            for archive_path in (bundle_tar, bootstrap_tar):
                with tarfile.open(archive_path, 'r:gz') as tf:
                    self.assertEqual(tf.extractfile('bin/hermitbox.real').read(), new_cli.read_bytes())
                    self.assertEqual(tf.extractfile('bin/process-tools.json').read(), pt_desc.read_bytes())
                    vm_info = tf.getmember('bin/vm-bundle.json')
                    self.assertEqual(vm_info.mode & 0o777, 0o444)
                    self.assertEqual(tf.extractfile(vm_info).read(), vm_desc.read_bytes())

            # Mismatched CLI version MUST be refused.
            bad_cli = root / 'bad-cli'
            bad_cli.write_text('#!/bin/sh\necho "hermitbox 9.9.9"\n', encoding='utf-8')
            bad_cli.chmod(0o755)
            with self.assertRaises(RuntimeError):
                mod.pack_from_stage(stage, dest, cli_bin=bad_cli)


if __name__ == '__main__':
    unittest.main()
