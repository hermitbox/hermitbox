# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""The input mirror's uploader against a loopback mirror and token service.

The mirror here keeps what it is given, as the Worker does, and answers HEAD and PUT; the token
service answers as GitHub's OIDC endpoint does. Nothing leaves loopback.
"""
import contextlib
import hashlib
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.parse

SCRIPT = Path(__file__).resolve().parent / 'mirror-inputs.py'
specification = importlib.util.spec_from_file_location('mirror_inputs', SCRIPT)
mirror_inputs = importlib.util.module_from_spec(specification)
specification.loader.exec_module(mirror_inputs)

PINNED = b'pinned upstream archive\x00'
OTHER = b'a build output nobody pinned'
DIGEST = hashlib.sha256(PINNED).hexdigest()
REQUEST_TOKEN = 'fixture-request-token'
ID_TOKEN = 'fixture-id-token'


class Mirror(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append(('GET', self.path, dict(self.headers)))
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        if self.headers.get('Authorization') != 'bearer ' + REQUEST_TOKEN:
            self.send_error(HTTPStatus.UNAUTHORIZED)
            return
        body = json.dumps({'value': ID_TOKEN, 'audience': query.get('audience')}).encode()
        self.send_response(HTTPStatus.OK)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_HEAD(self):
        self.server.requests.append(('HEAD', self.path, dict(self.headers)))
        self.send_response(HTTPStatus.OK if self.path in self.server.kept else HTTPStatus.NOT_FOUND)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_PUT(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        self.server.requests.append(('PUT', self.path, dict(self.headers)))
        if self.server.refuse:
            self.send_error(self.server.refuse)
            return
        self.server.kept[self.path] = body
        self.send_response(HTTPStatus.OK)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def log_message(self, *arguments):
        pass


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Mirror)
        self.server.requests, self.server.kept, self.server.refuse = [], {}, None
        thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base = f'http://127.0.0.1:{self.server.server_port}'
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.pins = self.root / 'pins.json'
        self.pins.write_text(json.dumps([{'url': 'https://upstream.invalid/a', 'sha256': DIGEST},
                                         {'nested': {'sha256': 'not a digest'}}]))
        # Process tools' cache: <sha256>/<name>; VM caches: <sha256>.archive.
        self.process = self.root / 'tool-inputs'
        (self.process / DIGEST).mkdir(parents=True)
        (self.process / DIGEST / 'input.tar.gz').write_bytes(PINNED)
        self.vm = self.root / 'vm-archives'
        self.vm.mkdir()
        (self.vm / (DIGEST + '.archive')).write_bytes(PINNED)
        (self.vm / (hashlib.sha256(OTHER).hexdigest() + '.archive')).write_bytes(OTHER)
        self.environ = {'HERMITBOX_INPUT_MIRROR': self.base,
                        'ACTIONS_ID_TOKEN_REQUEST_URL': self.base + '/token?api-version=2.0',
                        'ACTIONS_ID_TOKEN_REQUEST_TOKEN': REQUEST_TOKEN}
        no_proxy = patch.dict(os.environ, {'NO_PROXY': '127.0.0.1', 'no_proxy': '127.0.0.1'})
        no_proxy.start()
        self.addCleanup(no_proxy.stop)

    def run_script(self, *directories):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            status = mirror_inputs.main(['--pins', str(self.pins), *map(str, directories)], self.environ)
        self.output = output.getvalue()
        return status

    def methods(self):
        return [(method, urllib.parse.urlsplit(path).path) for method, path, _ in self.server.requests]

    def test_a_pinned_input_the_mirror_lacks_is_uploaded_once_with_the_oidc_token(self):
        self.assertEqual(self.run_script(self.process, self.vm), 0)
        path = '/sha256/' + DIGEST
        self.assertEqual(self.server.kept, {path: PINNED})
        self.assertEqual(self.methods(), [('HEAD', path), ('GET', '/token'), ('PUT', path)])
        token_request = self.server.requests[1]
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(token_request[1]).query),
                         {'api-version': ['2.0'], 'audience': ['https://cache.hbx.sh']})
        self.assertEqual(self.server.requests[2][2]['Authorization'], 'Bearer ' + ID_TOKEN)
        self.assertIn('1 uploaded, 0 present, 0 skipped, 0 failed', self.output)

    def test_every_request_names_hermitbox_not_urllib(self):
        self.assertEqual(self.run_script(self.process), 0)
        self.assertEqual([method for method, _ in self.methods()], ['HEAD', 'GET', 'PUT'])
        for method, _, headers in self.server.requests:
            self.assertEqual(headers.get('User-Agent'), mirror_inputs.archive_retry.USER_AGENT, method)

    def test_what_the_mirror_has_is_not_sent_again(self):
        self.server.kept['/sha256/' + DIGEST] = PINNED
        self.assertEqual(self.run_script(self.vm), 0)
        self.assertEqual(self.methods(), [('HEAD', '/sha256/' + DIGEST)])

    def test_a_file_whose_bytes_differ_from_its_name_is_not_uploaded(self):
        (self.vm / (DIGEST + '.archive')).write_bytes(b'corrupted cache entry')
        self.assertEqual(self.run_script(self.vm), 0)
        self.assertEqual(self.server.requests, [])

    def test_links_are_not_followed(self):
        linked = self.root / 'linked'
        linked.mkdir()
        (linked / (DIGEST + '.archive')).symlink_to(self.vm / (DIGEST + '.archive'))
        self.assertEqual(self.run_script(linked), 0)
        self.assertEqual(self.server.requests, [])

    def test_an_input_over_the_mirror_limit_is_skipped(self):
        with patch.object(mirror_inputs, 'MAX_INPUT_BYTES', len(PINNED) - 1):
            self.assertEqual(self.run_script(self.vm), 0)
        self.assertEqual(self.server.requests, [])
        self.assertIn('1 skipped', self.output)

    def test_a_refused_upload_warns_without_failing(self):
        self.server.refuse = HTTPStatus.BAD_GATEWAY
        self.assertEqual(self.run_script(self.vm), 0)
        self.assertIn('::warning title=Input mirror::Not mirrored', self.output)
        self.assertIn('1 failed', self.output)

    def test_an_unreachable_mirror_warns_without_failing_and_stops_at_once(self):
        self.pins.write_text(json.dumps([{'sha256': DIGEST}, {'sha256': hashlib.sha256(OTHER).hexdigest()}]))
        self.environ['HERMITBOX_INPUT_MIRROR'] = 'http://127.0.0.1:1'
        self.assertEqual(self.run_script(self.vm), 0)
        self.assertIn('::warning title=Input mirror::The mirror is unreachable', self.output)
        self.assertIn('0 uploaded, 0 present, 0 skipped, 1 failed', self.output)

    def test_a_job_without_an_oidc_token_uploads_nothing(self):
        del self.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']
        self.assertEqual(self.run_script(self.vm), 0)
        self.assertEqual(self.server.requests, [])
        self.assertIn('id-token: write', self.output)

    def test_a_turned_off_mirror_uploads_nothing(self):
        self.environ['HERMITBOX_INPUT_MIRROR'] = ''
        self.assertEqual(self.run_script(self.vm), 0)
        self.assertEqual(self.server.requests, [])

    def test_the_default_pins_are_the_templates_committed_digests(self):
        pins = mirror_inputs.pinned(sorted((mirror_inputs.REPOSITORY / 'templates').glob('**/*.json')))
        lock = json.loads((mirror_inputs.REPOSITORY / 'templates/process-tools/artifacts.json').read_text())
        self.assertTrue({item['sha256'] for item in lock} <= pins)
        self.assertTrue(all(mirror_inputs.archive_retry.SHA256.fullmatch(pin) for pin in pins))

    def test_the_limit_is_the_workers(self):
        limits = json.loads((mirror_inputs.REPOSITORY / 'infra/cache/limits.json').read_text())
        self.assertEqual(mirror_inputs.MAX_INPUT_BYTES, limits['maxInputBytes'])


if __name__ == '__main__':
    unittest.main()
