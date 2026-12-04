#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Tests for scripts/build-artifact-cache.py against an in-process HTTP stand-in."""
import hashlib
import http.server
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest

SPEC = importlib.util.spec_from_file_location(
    'build_artifact_cache', Path(__file__).resolve().with_name('build-artifact-cache.py')
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


class FakeCacheServer:
    def __init__(self):
        self.chunks: dict[str, bytes] = {}
        self.manifests: dict[str, bytes] = {}
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_HEAD(self):
                if self.path.startswith('/builds/chunks/'):
                    digest = self.path.removeprefix('/builds/chunks/')
                    self.send_response(200 if digest in outer.chunks else 404)
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self):
                if self.path.startswith('/builds/chunks/'):
                    digest = self.path.removeprefix('/builds/chunks/')
                    data = outer.chunks.get(digest)
                elif self.path.startswith('/builds/manifests/'):
                    key = self.path.removeprefix('/builds/manifests/')
                    data = outer.manifests.get(key)
                else:
                    data = None
                if data is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_PUT(self):
                if self.headers.get('Authorization') != 'Bearer test-session':
                    self.send_response(401)
                    self.end_headers()
                    return
                length = int(self.headers['Content-Length'])
                body = self.rfile.read(length)
                if self.path.startswith('/builds/chunks/'):
                    digest = self.path.removeprefix('/builds/chunks/')
                    if hashlib.sha256(body).hexdigest() != digest:
                        self.send_response(400)
                        self.end_headers()
                        return
                    outer.chunks[digest] = body
                    self.send_response(200)
                    self.end_headers()
                    return
                if self.path.startswith('/builds/manifests/'):
                    key = self.path.removeprefix('/builds/manifests/')
                    outer.manifests[key] = body
                    self.send_response(200)
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


import subprocess
import sys


class BuildArtifactCacheTest(unittest.TestCase):
    def test_input_hashes_are_stable_and_distinct(self):
        hashes = {kind: mod.compute_input_hash(kind) for kind in mod.INPUT_SPECS}
        self.assertEqual(set(hashes), {'process-tools', 'process-tools-sources', 'vm-artifacts', 'vm-upstream', 'debug-daemon', 'template-images'})
        for kind, digest in hashes.items():
            self.assertEqual(len(digest), 64, kind)
            self.assertEqual(digest, mod.compute_input_hash(kind), kind)
        self.assertEqual(len(set(hashes.values())), len(hashes))
        repo = Path(__file__).resolve().parent.parent
        vm_files = set(mod.tracked_files(repo, mod.INPUT_SPECS['vm-artifacts']['paths']))
        for required in (
            'templates/process-tools/package.py',
            'templates/archive_retry.py',
            'templates/archive_retry_test.py',
            'bpf/network.bpf.o',
        ):
            self.assertIn(required, vm_files)
        pt_files = set(mod.tracked_files(repo, mod.INPUT_SPECS['process-tools']['paths']))
        for required in (
            'templates/python-interpreter/requirements.txt',
            'templates/node-interpreter/package.json',
            'LICENSE.md',
        ):
            self.assertIn(required, pt_files)
        tpl_files = set(mod.tracked_files(repo, mod.INPUT_SPECS['template-images']['paths']))
        for required in (
            'templates/native-tools/Dockerfile',
            'templates/desktop/Dockerfile',
            'templates/browser/Dockerfile',
            'templates/python-interpreter/Dockerfile',
            'templates/node-interpreter/Dockerfile',
        ):
            self.assertIn(required, tpl_files)

    def test_version_bump_preserves_bundle_hashes_and_changes_debug_daemon(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            for rel, content in {
                'Cargo.toml': (
                    '[package]\nname = "hermitboxd"\nversion.workspace = true\n'
                    '[workspace.package]\nversion = "0.2.11"\n'
                    '[workspace.dependencies]\nhermitbox-agent = { path = "agent", version = "0.2", default-features = false }\n'
                ),
                'Cargo.lock': (
                    '[[package]]\nname = "hermitbox-agent"\nversion = "0.2.11"\n\n'
                    '[[package]]\nname = "hermitboxd"\nversion = "0.2.11"\n\n'
                    '[[package]]\nname = "serde"\nversion = "1.0.1"\nchecksum = "abcd"\n'
                ),
                'vm-image/Cargo.lock': (
                    '[[package]]\nname = "hermitbox-agent"\nversion = "0.2.11"\n\n'
                    '[[package]]\nname = "hermitboxd"\nversion = "0.2.11"\n'
                ),
                'vm-image/Cargo.toml': '[package]\nname = "hermitbox-vm-image"\nversion = "0.0.0"\n',
                'rust-toolchain.toml': '[toolchain]\nchannel = "1.99.0"\n',
                'src/main.rs': 'fn main() {}\n',
                'agent/Cargo.toml': '[package]\nname = "hermitbox-agent"\nversion.workspace = true\n',
                'agent/openapi.json': (
                    '{\n  "components": {},\n  "info": {\n    "title": "hermitbox sandbox agent",\n'
                    '    "version": "0.2.11"\n  },\n  "openapi": "3.1.0"\n}\n'
                ),
                'agent/src/main.rs': 'fn main() {}\n',
                'bpf/network.bpf.o': 'bpf',
                'templates/process-tools/package.py': 'pkg\n',
                'templates/process-tools/compatibility.json': '{}\n',
                'templates/process-tools/browser/protocol.json': '{}\n',
                'templates/process-tools/desktop/protocol.json': '{}\n',
                'templates/process-tools/desktop-full.json': '{}\n',
                'templates/vm-tools/release.sh': 'exit 0\n',
                'templates/native-tools/Dockerfile': 'FROM alpine\n',
                'templates/desktop/Dockerfile': 'FROM alpine\n',
                'templates/browser/Dockerfile': 'FROM alpine\n',
                'templates/python-interpreter/Dockerfile': 'FROM alpine\n',
                'templates/node-interpreter/Dockerfile': 'FROM alpine\n',
                'templates/archive_retry.py': 'x = 1\n',
                'templates/archive_retry_test.py': 'x = 2\n',
                'deploy/vm/vm-bundle.NOTICE': 'notice\n',
                'deploy/agentos.json': '{}\n',
                'deploy/daemon.json': '{}\n',
                'deploy/hermitboxd.service': '[Unit]\n',
                'deploy/hermitboxd-vm-worker.service': '[Unit]\n',
                'deploy/release-keys.pem': 'pem\n',
                'LICENSE.md': 'AGPL\n',
                'LICENSES/AGPL-3.0-only.txt': 'AGPL\n',
                'scripts/build-artifact-cache.py': '# cache\n',
            }.items():
                path = repo / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
            subprocess.run(['git', 'init', '-q'], cwd=repo, check=True)
            subprocess.run(['git', 'add', '.'], cwd=repo, check=True)

            before = {k: mod.compute_input_hash(k, repo) for k in mod.INPUT_SPECS}

            # Simulate raising release version from 0.2.11 -> 0.99.0 across all workspace manifests/locks and agent OpenAPI.
            (repo / 'Cargo.toml').write_text(
                '[package]\nname = "hermitboxd"\nversion.workspace = true\n'
                '[workspace.package]\nversion = "0.99.0"\n'
                '[workspace.dependencies]\nhermitbox-agent = { path = "agent", version = "0.99", default-features = false }\n',
                encoding='utf-8',
            )
            (repo / 'Cargo.lock').write_text(
                '[[package]]\nname = "hermitbox-agent"\nversion = "0.99.0"\n\n'
                '[[package]]\nname = "hermitboxd"\nversion = "0.99.0"\n\n'
                '[[package]]\nname = "serde"\nversion = "1.0.1"\nchecksum = "abcd"\n',
                encoding='utf-8',
            )
            (repo / 'vm-image/Cargo.lock').write_text(
                '[[package]]\nname = "hermitbox-agent"\nversion = "0.99.0"\n\n'
                '[[package]]\nname = "hermitboxd"\nversion = "0.99.0"\n',
                encoding='utf-8',
            )
            (repo / 'agent/openapi.json').write_text(
                '{\n  "components": {},\n  "info": {\n    "title": "hermitbox sandbox agent",\n'
                '    "version": "0.99.0"\n  },\n  "openapi": "3.1.0"\n}\n',
                encoding='utf-8',
            )
            after_bump = {k: mod.compute_input_hash(k, repo) for k in mod.INPUT_SPECS}

            for kind in ('process-tools', 'process-tools-sources', 'vm-artifacts', 'vm-upstream', 'template-images'):
                self.assertEqual(after_bump[kind], before[kind], f'{kind} must survive version bump')
            self.assertNotEqual(after_bump['debug-daemon'], before['debug-daemon'])

            # Editing a non-version line in agent/openapi.json MUST invalidate vm-artifacts.
            (repo / 'agent/openapi.json').write_text(
                '{\n  "components": {"x": 1},\n  "info": {\n    "title": "hermitbox sandbox agent",\n'
                '    "version": "0.99.0"\n  },\n  "openapi": "3.1.0"\n}\n',
                encoding='utf-8',
            )
            after_openapi = mod.compute_input_hash('vm-artifacts', repo)
            self.assertNotEqual(after_openapi, after_bump['vm-artifacts'])

            # Real dependency checksum change or Rust source change MUST invalidate vm-artifacts & debug-daemon.
            (repo / 'Cargo.lock').write_text(
                (repo / 'Cargo.lock').read_text(encoding='utf-8').replace('abcd', 'ef01'),
                encoding='utf-8',
            )
            after_dep = mod.compute_input_hash('vm-artifacts', repo)
            self.assertNotEqual(after_dep, after_openapi)
            (repo / 'src/main.rs').write_text('fn main() { println!("hi"); }\n', encoding='utf-8')
            self.assertNotEqual(mod.compute_input_hash('vm-artifacts', repo), after_dep)
            self.assertNotEqual(mod.compute_input_hash('debug-daemon', repo), after_bump['debug-daemon'])

    def test_set_descriptor_url_validates_fields_and_sets_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'canonical.json'
            dest = root / 'deploy/vm/vm-bundle.json'
            payload = {
                'url': 'https://github.com/hermitbox/hermitbox/releases/latest/download/hermitbox-vm-linux-x64.tar.gz',
                'sha256': 'a' * 64,
                'manifest_sha256': 'b' * 64,
                'bytes': 12345,
                'unpacked_bytes': 67890,
                'entries': 42,
            }
            src.write_text(json.dumps(payload), encoding='utf-8')
            release_url = 'https://github.com/hermitbox/hermitbox/releases/download/v0.3.0/hermitbox-vm-linux-x64.tar.gz'
            script = Path(__file__).resolve().with_name('build-artifact-cache.py')
            subprocess.run(
                [sys.executable, str(script), 'set-url', str(src), str(dest), release_url, '--mode', '0444'],
                check=True,
            )
            written = json.loads(dest.read_text(encoding='utf-8'))
            self.assertEqual(written['url'], release_url)
            self.assertEqual(written['sha256'], 'a' * 64)
            self.assertEqual(written['manifest_sha256'], 'b' * 64)
            self.assertEqual(written['bytes'], 12345)
            self.assertEqual(written['unpacked_bytes'], 67890)
            self.assertEqual(written['entries'], 42)
            self.assertEqual(dest.stat().st_mode & 0o777, 0o444)
            # Writing again over 0444 destination succeeds.
            release_url_2 = 'https://github.com/hermitbox/hermitbox/releases/download/v0.3.1/hermitbox-vm-linux-x64.tar.gz'
            mod.set_descriptor_url(src, dest, release_url_2, 0o444)
            self.assertEqual(json.loads(dest.read_text(encoding='utf-8'))['url'], release_url_2)

            with self.assertRaises(ValueError):
                mod.set_descriptor_url(src, dest, 'http://insecure.example/a.tar.gz')
            bad = root / 'bad.json'
            bad.write_text(json.dumps({**payload, 'sha256': 'short'}), encoding='utf-8')
            with self.assertRaises(ValueError):
                mod.set_descriptor_url(bad, dest, release_url)
            bad.write_text(json.dumps({**payload, 'bytes': 0}), encoding='utf-8')
            with self.assertRaises(ValueError):
                mod.set_descriptor_url(bad, dest, release_url)
            bad.write_text(json.dumps({**payload, 'url': 'http://old'}), encoding='utf-8')
            with self.assertRaises(ValueError):
                mod.set_descriptor_url(bad, dest, release_url)

    def test_chunked_publish_and_verified_fetch(self):
        cache = FakeCacheServer()
        old_chunk_size = mod.CHUNK_BYTES
        mod.CHUNK_BYTES = 1024
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                src = root / 'payload.bin'
                payload = bytes(range(256)) * 11  # 2816 bytes -> 3 chunks
                src.write_bytes(payload)
                input_hash = 'a' * 64
                manifest = mod.publish_files(cache.base, 'vm-artifacts', input_hash, [src], 'test-session')
                self.assertEqual(len(manifest['files'][0]['chunks']), 3)
                # The first two 1024-byte chunks are identical, proving chunk deduplication.
                self.assertEqual(len(cache.chunks), 2)

                dest = root / 'restored'
                self.assertTrue(mod.fetch_files(cache.base, 'vm-artifacts', input_hash, dest))
                self.assertEqual((dest / 'payload.bin').read_bytes(), payload)

                # Corrupt a chunk and verify fetch fails cleanly.
                first_chunk = manifest['files'][0]['chunks'][0]['sha256']
                cache.chunks[first_chunk] = b'corrupted'
                with self.assertRaises(ValueError):
                    mod.fetch_files(cache.base, 'vm-artifacts', input_hash, root / 'bad')
        finally:
            mod.CHUNK_BYTES = old_chunk_size
            cache.close()

    def test_missing_manifest_returns_false(self):
        cache = FakeCacheServer()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                self.assertFalse(mod.fetch_files(cache.base, 'process-tools', 'b' * 64, Path(tmp)))
        finally:
            cache.close()

    def test_binding_verifies_input_hash_and_file_digests(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / 'hermitbox-vm-linux-x64.tar.gz'
            desc = root / 'vm-bundle.json'
            archive.write_bytes(b'real-vm-archive')
            desc.write_text('{"sha256":"abc"}\n', encoding='utf-8')
            binding = root / 'cache-binding-vm-artifacts.json'
            input_hash = 'c' * 64

            mod.write_binding('vm-artifacts', input_hash, binding, [archive, desc])
            mod.verify_binding('vm-artifacts', input_hash, binding, [desc])
            mod.verify_binding('vm-artifacts', input_hash, binding, [archive, desc])

            with self.assertRaises(ValueError):
                mod.verify_binding('vm-artifacts', 'd' * 64, binding, [archive])
            with self.assertRaises(ValueError):
                mod.verify_binding('process-tools', input_hash, binding, [archive])

            archive.write_bytes(b'tampered-archive')
            with self.assertRaises(ValueError):
                mod.verify_binding('vm-artifacts', input_hash, binding, [archive])

    def test_worker_manifest_route_matches_input_specs(self):
        import re

        repo = Path(__file__).resolve().parent.parent
        worker_src = (repo / 'infra/cache/src/index.ts').read_text(encoding='utf-8')
        match = re.search(r'ROUTE_BUILD_MANIFEST\s*=\s*\n?\s*/\^\\/builds\\/manifests\\/\(([^)]+)\)', worker_src)
        self.assertIsNotNone(match, 'ROUTE_BUILD_MANIFEST missing in infra/cache/src/index.ts')
        worker_kinds = set(match.group(1).split('|'))
        self.assertEqual(worker_kinds, set(mod.INPUT_SPECS))

    def test_stamp_archive_updates_embedded_notices_and_descriptors(self):
        import importlib.util
        import tarfile

        repo = Path(__file__).resolve().parent.parent
        spec = importlib.util.spec_from_file_location('pt_pkg', repo / 'templates/process-tools/package.py')
        assert spec and spec.loader
        pkg = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(pkg)

        canonical_url = 'https://github.com/hermitbox/hermitbox/releases/latest/download/hermitbox-process-tools-linux-x64.tar.gz'
        canonical_src = 'https://github.com/hermitbox/hermitbox/releases/latest/download/hermitbox-process-tools-sources.tar.gz'
        versioned_url = 'https://github.com/hermitbox/hermitbox/releases/download/v0.3.0/hermitbox-process-tools-linux-x64.tar.gz'
        versioned_src = 'https://github.com/hermitbox/hermitbox/releases/download/v0.3.0/hermitbox-process-tools-sources.tar.gz'

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pt_tree = root / 'pt-tree'
            (pt_tree / 'bin').mkdir(parents=True)
            (pt_tree / 'notices').mkdir(parents=True)
            (pt_tree / 'bin/tool').write_text('#!/bin/sh\necho ok\n', encoding='utf-8')
            (pt_tree / 'bin/tool').chmod(0o755)
            (pt_tree / 'bin/alias').symlink_to('tool')
            src_digest = 'd' * 64
            notice_payload = {
                'distribution': {
                    'url': canonical_src,
                    'sha256': src_digest,
                    'manifest_sha256': 'e' * 64,
                    'bytes': 999,
                    'unpacked_bytes': 1234,
                    'entries': 3,
                },
                'inputs': [{'name': 'demo'}],
            }
            notice_file = pt_tree / 'notices/source-distribution.json'
            notice_file.write_text(json.dumps(notice_payload, indent=2) + '\n', encoding='utf-8')
            manifest_obj = {
                'format': 1,
                'files': [
                    {'path': 'bin/alias', 'link': 'tool'},
                    {'path': 'bin/tool', 'sha256': pkg.digest(pt_tree / 'bin/tool')},
                    {'path': 'notices/source-distribution.json', 'sha256': pkg.digest(notice_file)},
                ],
            }
            (pt_tree / 'manifest.json').write_text(json.dumps(manifest_obj, indent=2) + '\n', encoding='utf-8')

            canonical_tar = root / 'canonical-pt.tar.gz'
            canonical_desc_obj = pkg.package(pt_tree, canonical_tar, canonical_url)
            canonical_desc = root / 'canonical-pt.json'
            canonical_desc.write_text(json.dumps(canonical_desc_obj, indent=2) + '\n', encoding='utf-8')

            stamped_tar = root / 'stamped-pt.tar.gz'
            stamped_desc = root / 'stamped-pt.json'
            script = Path(__file__).resolve().with_name('build-artifact-cache.py')
            subprocess.run(
                [
                    sys.executable,
                    str(script),
                    'stamp-archive',
                    str(canonical_tar),
                    str(stamped_tar),
                    str(stamped_desc),
                    '--url',
                    versioned_url,
                    '--source-url',
                    versioned_src,
                    '--expected-descriptor',
                    str(canonical_desc),
                ],
                check=True,
            )

            written_desc = json.loads(stamped_desc.read_text(encoding='utf-8'))
            self.assertEqual(written_desc['url'], versioned_url)
            self.assertEqual(written_desc['sha256'], mod.file_sha256(stamped_tar))
            self.assertEqual(written_desc['bytes'], stamped_tar.stat().st_size)

            extracted = root / 'extracted-pt'
            with tarfile.open(stamped_tar, 'r:gz') as archive:
                archive.extractall(extracted, filter='tar')
            pkg.verify(extracted)
            stamped_notice = json.loads((extracted / 'notices/source-distribution.json').read_text(encoding='utf-8'))
            self.assertEqual(stamped_notice['distribution']['url'], versioned_src)
            self.assertEqual(stamped_notice['distribution']['sha256'], src_digest)
            self.assertEqual(stamped_notice['inputs'], [{'name': 'demo'}])
            self.assertEqual(pkg.digest(extracted / 'manifest.json'), written_desc['manifest_sha256'])
            self.assertEqual(len(list(extracted.rglob('*'))), written_desc['entries'])

            # Test mismatched expected_descriptor refusal.
            bad_desc = root / 'bad-desc.json'
            bad_desc.write_text(json.dumps({**canonical_desc_obj, 'manifest_sha256': '0' * 64}), encoding='utf-8')
            with self.assertRaises(ValueError):
                mod.stamp_archive_urls(
                    canonical_tar, root / 'fail.tar.gz', root / 'fail.json', versioned_url, versioned_src, bad_desc
                )

            # Test VM bundle format (entries include bytes + mode, flat notice object) and Python gzip fallback + mode 0444.
            vm_tree = root / 'vm-tree'
            (vm_tree / 'notices').mkdir(parents=True)
            vm_notice_file = vm_tree / 'notices/source-distribution.json'
            vm_notice_file.write_text(
                json.dumps(
                    {
                        'url': 'https://github.com/hermitbox/hermitbox/releases/latest/download/hermitbox-vm-sources.tar.gz',
                        'sha256': src_digest,
                        'manifest_sha256': 'f' * 64,
                        'bytes': 555,
                        'unpacked_bytes': 777,
                        'entries': 2,
                    },
                    indent=2,
                )
                + '\n',
                encoding='utf-8',
            )
            vm_manifest = {
                'format': 1,
                'files': [
                    {
                        'path': 'notices/source-distribution.json',
                        'bytes': vm_notice_file.stat().st_size,
                        'sha256': pkg.digest(vm_notice_file),
                        'mode': 0o644,
                    }
                ],
            }
            (vm_tree / 'manifest.json').write_text(json.dumps(vm_manifest, indent=2) + '\n', encoding='utf-8')
            vm_in = root / 'canonical-vm.tar.gz'
            vm_desc_obj = pkg.package(
                vm_tree,
                vm_in,
                'https://github.com/hermitbox/hermitbox/releases/latest/download/hermitbox-vm-linux-x64.tar.gz',
            )
            vm_desc_in = root / 'canonical-vm.json'
            vm_desc_in.write_text(json.dumps(vm_desc_obj, indent=2) + '\n', encoding='utf-8')

            orig_which = mod.shutil.which
            mod.shutil.which = lambda _name: None
            try:
                vm_out = root / 'stamped-vm.tar.gz'
                vm_desc_out = root / 'deploy/vm/vm-bundle.json'
                result = mod.stamp_archive_urls(
                    vm_in,
                    vm_out,
                    vm_desc_out,
                    'https://github.com/hermitbox/hermitbox/releases/download/v0.3.0/hermitbox-vm-linux-x64.tar.gz',
                    'https://github.com/hermitbox/hermitbox/releases/download/v0.3.0/hermitbox-vm-sources.tar.gz',
                    vm_desc_in,
                    mode=0o444,
                )
            finally:
                mod.shutil.which = orig_which

            self.assertEqual(vm_desc_out.stat().st_mode & 0o777, 0o444)
            vm_extracted = root / 'extracted-vm'
            with tarfile.open(vm_out, 'r:gz') as archive:
                archive.extractall(vm_extracted, filter='tar')
            vm_notice_after = json.loads((vm_extracted / 'notices/source-distribution.json').read_text(encoding='utf-8'))
            self.assertEqual(
                vm_notice_after['url'],
                'https://github.com/hermitbox/hermitbox/releases/download/v0.3.0/hermitbox-vm-sources.tar.gz',
            )
            vm_manifest_after = json.loads((vm_extracted / 'manifest.json').read_text(encoding='utf-8'))
            self.assertEqual(
                vm_manifest_after['files'][0]['bytes'],
                (vm_extracted / 'notices/source-distribution.json').stat().st_size,
            )
            self.assertEqual(
                vm_manifest_after['files'][0]['sha256'],
                mod.file_sha256(vm_extracted / 'notices/source-distribution.json'),
            )
            self.assertEqual(result['manifest_sha256'], mod.file_sha256(vm_extracted / 'manifest.json'))


if __name__ == '__main__':
    unittest.main()
