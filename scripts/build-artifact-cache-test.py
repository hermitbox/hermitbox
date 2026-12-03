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


class BuildArtifactCacheTest(unittest.TestCase):
    def test_input_hashes_are_stable_and_distinct(self):
        h1 = mod.compute_input_hash('process-tools')
        h2 = mod.compute_input_hash('process-tools-sources')
        h3 = mod.compute_input_hash('vm-artifacts')
        self.assertEqual(len(h1), 64)
        self.assertEqual(len({h1, h2, h3}), 3)
        self.assertEqual(h1, mod.compute_input_hash('process-tools'))
        repo = Path(__file__).resolve().parent.parent
        vm_files = set(mod.tracked_files(repo, mod.INPUT_SPECS['vm-artifacts']['paths']))
        for required in (
            'templates/process-tools/package.py',
            'templates/archive_retry.py',
            'templates/archive_retry_test.py',
        ):
            self.assertIn(required, vm_files)
        pt_files = set(mod.tracked_files(repo, mod.INPUT_SPECS['process-tools']['paths']))
        for required in (
            'templates/python-interpreter/requirements.txt',
            'templates/node-interpreter/package.json',
            'LICENSE.md',
        ):
            self.assertIn(required, pt_files)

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
