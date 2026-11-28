# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise the celld asset fetcher's curl timeouts, credentials and digest checks on loopback."""

import hashlib
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest


FETCH = Path(__file__).resolve().parents[1] / "integrations/celld/upstream/fetch-asset.sh"
ARCHIVE = b"pinned release archive\n"
TOKEN = "fixture"


class Release(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append((self.path, self.headers.get("Authorization")))
        if self.path == "/timeout":
            self.server.finished.wait(10)
            return
        if self.path == "/busy":
            self.send_error(HTTPStatus.SERVICE_UNAVAILABLE)
            return
        if self.path == "/rate-limited":
            self.send_error(HTTPStatus.TOO_MANY_REQUESTS)
            return
        if self.path not in ("/asset", "/source", "/wrong"):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        body = b"different archive" if self.path == "/wrong" else ARCHIVE
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class CelldAsset(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.archive = self.directory / "celld.gz"
        (self.directory / ".curlrc").write_text("fail\nmax-time = 1\nretry = 0\n")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Release)
        self.server.requests = []
        self.server.finished = threading.Event()
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.finished.set)

    def fetch(self, api, source="/source"):
        base = f"http://127.0.0.1:{self.server.server_port}"
        return subprocess.run(
            ["sh", FETCH, base + api, base + source, hashlib.sha256(ARCHIVE).hexdigest(), self.archive],
            env={"PATH": os.defpath, "CURL_HOME": str(self.directory), "HERMITBOX_ASSET_API_TOKEN": TOKEN},
            capture_output=True, text=True, timeout=10,
        )

    def test_primary_succeeds(self):
        result = self.fetch("/asset")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.archive.read_bytes(), ARCHIVE)
        self.assertEqual(self.server.requests, [("/asset", f"Bearer {TOKEN}")])

    def test_transient_api_failure_uses_anonymous_source(self):
        for api in ("/timeout", "/busy", "/rate-limited"):
            with self.subTest(api=api):
                self.server.requests.clear()
                result = self.fetch(api)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.archive.read_bytes(), ARCHIVE)
                self.assertEqual(self.server.requests, [(api, f"Bearer {TOKEN}"), ("/source", None)])

    def test_missing_asset_or_wrong_digest_fails(self):
        for api in ("/missing", "/wrong"):
            with self.subTest(api=api):
                self.server.requests.clear()
                self.assertNotEqual(self.fetch(api).returncode, 0)
                self.assertEqual(self.server.requests, [(api, f"Bearer {TOKEN}")])
                self.assertFalse(self.archive.exists())

    def test_wrong_source_digest_fails(self):
        result = self.fetch("/timeout", "/wrong")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.server.requests, [("/timeout", f"Bearer {TOKEN}"), ("/wrong", None)])
        self.assertFalse(self.archive.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
