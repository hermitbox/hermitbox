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


if __name__ == '__main__':
    unittest.main()
