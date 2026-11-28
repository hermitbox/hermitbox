# SPDX-License-Identifier: AGPL-3.0-only
"""The templates' one download retry policy against real HTTP answers, on a clock that never sleeps.

The VM inventory and native installer suites reuse this loopback fixture; process tools' own
suite drives the same policy through archive_inputs. No public archive or credential is
needed, and the HTTPS shim exists only inside these tests.
"""
import contextlib
import hashlib
from http import HTTPStatus
import http.client
import http.server
import io
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

import archive_retry

PAYLOAD = b'complete immutable archive\x00\xff'
DIGEST = hashlib.sha256(PAYLOAD).hexdigest()


class Clock:
    def __init__(self):
        self.now = 0.0
        self.waits = []

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds
        self.waits.append(seconds)


class Interrupted:
    """A real HTTP body that ends before its declared length."""

    def __init__(self, payload):
        self.payload = payload


class Archive(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append((self.path, dict(self.headers)))
        answers = self.server.script.get(self.path, [HTTPStatus.NOT_FOUND])
        answer = answers.pop(0) if len(answers) > 1 else answers[0]
        if isinstance(answer, tuple):
            self.send_response(answer[0])
            self.send_header('Location', answer[1])
            self.send_header('Content-Length', '0')
            self.end_headers()
        elif isinstance(answer, (bytes, Interrupted)):
            payload = answer.payload if isinstance(answer, Interrupted) else answer
            self.send_response(HTTPStatus.OK)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload[:len(payload) // 2] if isinstance(answer, Interrupted) else payload)
            self.close_connection = True
        else:
            self.send_error(answer)

    def log_message(self, *arguments):
        pass


class LoopbackHTTPS(urllib.request.HTTPSHandler):
    """Keep HTTPS URLs/redirect checks while using this test's plain loopback HTTP server."""

    def https_open(self, request):
        return self.do_open(http.client.HTTPConnection, request)


class ArchiveFixture(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Archive)
        self.server.requests, self.server.script = [], {}
        thread = threading.Thread(target=self.server.serve_forever,
                                  kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.http = f'http://127.0.0.1:{self.server.server_port}'
        self.https = f'https://127.0.0.1:{self.server.server_port}'
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.clock = Clock()
        mocked_time = patch.object(archive_retry, 'time', self.clock)
        mocked_time.start()
        self.addCleanup(mocked_time.stop)
        # No suite reaches the real input mirror; its own tests point it at this server.
        for mocked in [patch.dict(os.environ, {'HERMITBOX_INPUT_MIRROR': ''}),
                       patch.object(archive_retry, '_mirror_unreachable', False)]:
            mocked.start()
            self.addCleanup(mocked.stop)
        # This fixture never uses an inherited proxy for its local HTTP transport.
        build_opener = urllib.request.build_opener
        self.opener = build_opener(urllib.request.ProxyHandler({}), LoopbackHTTPS())
        factory = patch.object(urllib.request, 'build_opener',
                               lambda *handlers: build_opener(urllib.request.ProxyHandler({}),
                                                             LoopbackHTTPS(), *handlers))
        factory.start()
        self.addCleanup(factory.stop)
        output = contextlib.redirect_stderr(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)

    def paths(self):
        return [path for path, _ in self.server.requests]

    def retrieve(self, path='/archive', mirrors=(), sha256=None, headers=None):
        return archive_retry.request(self.http + path, lambda response: response.read(),
                                     opener=self.opener, mirrors=mirrors, sha256=sha256, headers=headers)

    def input_mirror(self, base=None):
        """Point the input mirror at this server's /inputs, answering for PAYLOAD's digest there."""
        os.environ['HERMITBOX_INPUT_MIRROR'] = (base or self.http) + '/inputs/'
        return '/inputs/sha256/' + DIGEST


class RetryTests(ArchiveFixture):
    def test_outages_and_rate_limits_recover_with_doubling_waits(self):
        self.server.script['/archive'] = [HTTPStatus.GATEWAY_TIMEOUT, HTTPStatus.TOO_MANY_REQUESTS,
                                          HTTPStatus.SERVICE_UNAVAILABLE, PAYLOAD]
        self.assertEqual(self.retrieve(), PAYLOAD)
        first = archive_retry.FIRST_RETRY_WAIT
        self.assertEqual(self.clock.waits, [first, 2 * first, 4 * first])
        self.assertEqual(self.paths(), ['/archive'] * 4)

    def test_only_a_retry_asks_caches_for_a_fresh_answer(self):
        self.server.script['/archive'] = [HTTPStatus.BAD_GATEWAY, PAYLOAD]
        self.assertEqual(self.retrieve(), PAYLOAD)
        self.assertEqual([headers.get('Cache-Control') for _, headers in self.server.requests],
                         [None, 'no-cache'])

    def test_the_entire_server_error_class_is_retried(self):
        for status in archive_retry.SERVER_ERRORS:
            with self.subTest(status=status):
                self.server.script['/archive'] = [status, PAYLOAD]
                self.assertEqual(self.retrieve(), PAYLOAD)
        unnamed = archive_retry.SERVER_ERRORS.stop - 1
        with self.assertRaises(ValueError):
            HTTPStatus(unnamed)

    def test_origin_client_refusals_do_not_wait_or_contact_a_mirror(self):
        self.server.script['/mirror'] = [PAYLOAD]
        for status in [HTTPStatus.NOT_FOUND, HTTPStatus.FORBIDDEN, HTTPStatus.REQUEST_TIMEOUT]:
            with self.subTest(status=status):
                self.server.requests.clear()
                self.server.script['/archive'] = [status]
                with self.assertRaises(urllib.error.HTTPError) as refused:
                    self.retrieve(mirrors=(self.http + '/mirror',))
                self.assertEqual(refused.exception.code, status)
                self.assertEqual(self.paths(), ['/archive'])
                self.assertEqual(self.clock.waits, [])

    def test_a_refusing_mirror_is_removed_while_the_origin_recovers(self):
        self.server.script['/archive'] = [HTTPStatus.BAD_GATEWAY] * 2 + [PAYLOAD]
        self.assertEqual(self.retrieve(mirrors=(self.http + '/missing',)), PAYLOAD)
        self.assertEqual(self.paths(), ['/archive', '/missing', '/archive', '/archive'])

    def test_stalled_sources_share_one_deadline(self):
        opened = []

        class Stalled:
            def open(inner, request, timeout):
                opened.append((request.full_url, timeout))
                self.clock.now += timeout
                raise TimeoutError('The fixture source stalled')

        with self.assertRaises(TimeoutError):
            archive_retry.request(self.http + '/archive', lambda response: response.read(),
                                  opener=Stalled(), mirrors=(self.http + '/mirror',))
        self.assertLessEqual(self.clock.now, archive_retry.RETRY_BUDGET)
        self.assertLessEqual(sum(self.clock.waits), archive_retry.RETRY_BUDGET)
        self.assertLess(opened[-1][1], archive_retry.REQUEST_TIMEOUT)
        self.assertTrue(any(url.endswith('/mirror') for url, _ in opened))

    def test_a_connection_timeout_retries_then_recovers(self):
        self.server.script['/archive'] = [PAYLOAD]
        first = True

        class Once:
            def open(inner, request, timeout):
                nonlocal first
                if first:
                    first = False
                    raise TimeoutError('The first connection timed out')
                return self.opener.open(request, timeout=timeout)

        self.assertEqual(archive_retry.request(self.http + '/archive', lambda response: response.read(),
                                               opener=Once()), PAYLOAD)
        self.assertEqual(len(self.clock.waits), 1)

    def test_a_healthy_stream_may_finish_after_the_retry_deadline(self):
        self.server.script['/archive'] = [PAYLOAD]

        def consume(response):
            self.clock.now += archive_retry.RETRY_BUDGET + 1
            return response.read()

        self.assertEqual(archive_retry.request(self.http + '/archive', consume, opener=self.opener), PAYLOAD)
        self.assertEqual(self.clock.waits, [])

    def test_an_incomplete_response_is_retried(self):
        self.server.script['/archive'] = [Interrupted(PAYLOAD), PAYLOAD]
        self.assertEqual(self.retrieve(), PAYLOAD)
        self.assertEqual(self.paths(), ['/archive', '/archive'])

    def test_an_outage_exhausts_its_budget(self):
        self.server.script['/archive'] = [HTTPStatus.SERVICE_UNAVAILABLE]
        with self.assertRaises(urllib.error.HTTPError) as refused:
            self.retrieve()
        self.assertEqual(refused.exception.code, HTTPStatus.SERVICE_UNAVAILABLE)
        self.assertLessEqual(sum(self.clock.waits), archive_retry.RETRY_BUDGET)
        self.assertEqual(len(self.paths()), len(self.clock.waits) + 1)


class InputMirrorTests(ArchiveFixture):
    def test_a_known_digest_puts_the_input_mirror_first(self):
        mirrored = self.input_mirror()
        self.assertEqual(archive_retry.sources(self.http + '/archive', DIGEST, [self.http + '/mirror']),
                         [self.http + mirrored, self.http + '/archive', self.http + '/mirror'])
        self.assertEqual(archive_retry.sources(self.http + '/archive'), [self.http + '/archive'])
        os.environ['HERMITBOX_INPUT_MIRROR'] = ''
        self.assertEqual(archive_retry.sources(self.http + '/archive', DIGEST), [self.http + '/archive'])
        for wrong in [DIGEST.upper(), DIGEST[:-1], 'sha256:' + DIGEST]:
            with self.subTest(digest=wrong), self.assertRaises(ValueError):
                archive_retry.sources(self.http + '/archive', wrong)

    def test_the_default_mirror_is_the_project_cache(self):
        del os.environ['HERMITBOX_INPUT_MIRROR']
        self.assertEqual(archive_retry.sources('https://upstream.invalid/a', DIGEST)[0],
                         archive_retry.INPUT_MIRROR + '/sha256/' + DIGEST)

    def test_a_mirrored_input_never_reaches_upstream(self):
        mirrored = self.input_mirror()
        self.server.script[mirrored] = [PAYLOAD]
        self.assertEqual(self.retrieve(sha256=DIGEST), PAYLOAD)
        self.assertEqual(self.paths(), [mirrored])

    def test_a_missing_copy_goes_upstream_at_once(self):
        mirrored = self.input_mirror()
        self.server.script['/archive'] = [PAYLOAD]
        self.assertEqual(self.retrieve(sha256=DIGEST), PAYLOAD)
        self.assertEqual(self.paths(), [mirrored, '/archive'])
        self.assertEqual(self.clock.waits, [])
        # The origin's first answer is its first try: the mirror's miss asks no cache to refresh.
        self.assertIsNone(self.server.requests[1][1].get('Cache-Control'))

    def test_other_bytes_from_the_mirror_go_upstream(self):
        mirrored = self.input_mirror()
        for answer in [b'x' * len(PAYLOAD), PAYLOAD[:-1], Interrupted(PAYLOAD)]:
            with self.subTest(answer=answer):
                self.server.requests.clear()
                self.server.script[mirrored] = [answer]
                self.server.script['/archive'] = [PAYLOAD]
                self.assertEqual(self.retrieve(sha256=DIGEST), PAYLOAD)
                self.assertEqual(self.paths(), [mirrored, '/archive'])
                self.assertEqual(self.clock.waits, [])

    def test_a_failing_mirror_spends_no_retry_budget(self):
        mirrored = self.input_mirror()
        self.server.script[mirrored] = [HTTPStatus.SERVICE_UNAVAILABLE]
        self.server.script['/archive'] = [HTTPStatus.BAD_GATEWAY, PAYLOAD]
        self.assertEqual(self.retrieve(sha256=DIGEST), PAYLOAD)
        self.assertEqual(self.paths(), [mirrored, '/archive', '/archive'])
        self.assertEqual(self.clock.waits, [archive_retry.FIRST_RETRY_WAIT])

    def test_a_refused_pin_still_fails_after_a_mirror_miss(self):
        mirrored = self.input_mirror()
        with self.assertRaises(urllib.error.HTTPError) as refused:
            self.retrieve(sha256=DIGEST, mirrors=(self.http + '/mirror',))
        self.assertEqual(refused.exception.code, HTTPStatus.NOT_FOUND)
        self.assertEqual(self.paths(), [mirrored, '/archive'])

    def test_an_unreachable_mirror_is_asked_once_per_process(self):
        self.input_mirror('http://127.0.0.1:1')  # The reserved tcpmux port: nothing listens there.
        self.server.script['/archive'] = [PAYLOAD]
        opened = []

        class Recording:
            def open(inner, request, timeout):
                opened.append((request.full_url, timeout))
                return self.opener.open(request, timeout=timeout)

        for _ in range(2):
            self.assertEqual(archive_retry.request(self.http + '/archive', lambda response: response.read(),
                                                   opener=Recording(), sha256=DIGEST), PAYLOAD)
        self.assertEqual([url for url, _ in opened],
                         ['http://127.0.0.1:1/inputs/sha256/' + DIGEST, self.http + '/archive', self.http + '/archive'])
        self.assertEqual(opened[0][1], archive_retry.MIRROR_TIMEOUT)
        self.assertEqual(self.clock.waits, [])

    def test_an_origin_credential_never_reaches_the_mirror(self):
        mirrored = self.input_mirror()
        self.server.script[mirrored] = [PAYLOAD]
        self.assertEqual(self.retrieve(sha256=DIGEST, headers={'Authorization': 'Bearer fixture',
                                                               'User-Agent': 'fixture'}), PAYLOAD)
        (path, headers), = self.server.requests
        self.assertEqual(path, mirrored)
        self.assertNotIn('Authorization', headers)
        self.assertEqual(headers.get('User-Agent'), 'fixture')


class IdentityTests(ArchiveFixture):
    def test_every_request_names_hermitbox_and_its_repository(self):
        mirrored = self.input_mirror()
        self.server.script['/archive'] = [HTTPStatus.SERVICE_UNAVAILABLE, PAYLOAD]
        self.assertEqual(self.retrieve(sha256=DIGEST), PAYLOAD)
        self.assertEqual(self.paths(), [mirrored, '/archive', '/archive'])
        agents = {headers.get('User-Agent') for _, headers in self.server.requests}
        self.assertEqual(agents, {archive_retry.USER_AGENT})
        self.assertIn('https://github.com/hermitbox/hermitbox', archive_retry.USER_AGENT)
        self.assertNotIn('Python-urllib', archive_retry.USER_AGENT)

    def test_a_callers_own_user_agent_is_kept_whatever_its_case(self):
        self.server.script['/archive'] = [PAYLOAD]
        self.assertEqual(self.retrieve(headers={'user-agent': 'fixture'}), PAYLOAD)
        (_, headers), = self.server.requests
        self.assertEqual(headers.get('User-Agent'), 'fixture')
        self.assertEqual(archive_retry.identified({'Accept': 'x'}),
                         {'Accept': 'x', 'User-Agent': archive_retry.USER_AGENT})


if __name__ == '__main__':
    unittest.main()
