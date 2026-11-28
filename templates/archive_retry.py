# SPDX-License-Identifier: AGPL-3.0-only
"""The one retry policy for downloading pinned build inputs: process, VM and native tools.

An input whose digest the caller knows is read first from the content-addressed input mirror
(`HERMITBOX_INPUT_MIRROR`, `/sha256/<digest>`): one try, and anything but the pinned bytes moves on
at once to the pinned address, so the mirror never spends the retry budget and never decides
what is kept. A failed attempt is tried again with doubling waits until about three minutes after
the first try, across the input's mirrors. A timeout, a dropped or incomplete response, a 429 and any 5xx
are tried again; any other refusal of the pinned address fails at once. Callers keep their own
authentication, redirect, size and digest checks: the digest alone decides whether bytes are
kept. Locked Go module reads follow the same policy (vm-tools/go_acquisition.py). This module
neither caches nor verifies bytes, and package managers' own resolution never comes here.
"""
import datetime
import hashlib
import http.client
from http import HTTPStatus
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.request

# A failed download is tried again, with doubling waits, until this long after its first try:
# long enough to wait out an archive's brief outage, short enough to end a job that can't.
RETRY_BUDGET = datetime.timedelta(minutes=3).total_seconds()
FIRST_RETRY_WAIT = datetime.timedelta(seconds=5).total_seconds()
LONGEST_RETRY_WAIT = datetime.timedelta(minutes=1).total_seconds()
# A stalled upstream leaves time to try independent mirrors. This bounds socket inactivity;
# a healthy archive stream may take longer than the retry budget to finish.
REQUEST_TIMEOUT = datetime.timedelta(seconds=30).total_seconds()
# RFC 9110 section 15.6: 5xx is the server-error class, including codes Python's HTTPStatus
# doesn't name, such as a CDN's own 52x.
SERVER_ERRORS = range(500, 600)
# ConnectionError covers a short body a caller counts itself; HTTPException covers urllib's own
# IncompleteRead and a connection closed before the status line.
NETWORK_ERRORS = (urllib.error.URLError, ConnectionError, TimeoutError, ssl.SSLError,
                  http.client.HTTPException)
# The content-addressed copy of pinned inputs that main's CI keeps (infra/cache/). An empty
# HERMITBOX_INPUT_MIRROR turns it off.
INPUT_MIRROR = 'https://cache.hbx.sh'
# A mirror that answers at all answers at once; a stalled one costs this, not the origin's timeout.
MIRROR_TIMEOUT = datetime.timedelta(seconds=10).total_seconds()
SHA256 = re.compile(r'[0-9a-f]{64}')
# Every request says who asks: the Browser Integrity Check in front of the input mirror refuses
# urllib's own "Python-urllib/x.y". A caller that names its own User-Agent keeps it.
USER_AGENT = 'hermitbox (+https://github.com/hermitbox/hermitbox)'
# Once the mirror can't be reached, the rest of this process's downloads go straight upstream.
_mirror_unreachable = False


def transient_status(code):
    """Whether an HTTP answer could change on another try: 5xx or 429, never another refusal."""
    return code in SERVER_ERRORS or code == HTTPStatus.TOO_MANY_REQUESTS


def transient(error):
    """Whether trying again could help: a refusal other than 5xx or 429 means a wrong pin."""
    if isinstance(error, urllib.error.HTTPError):
        return transient_status(error.code)
    return True


def identified(headers=None):
    """A copy of headers that carries USER_AGENT, unless it names a User-Agent of its own."""
    asked = dict(headers or {})
    if not any(name.lower() == 'user-agent' for name in asked):
        asked['User-Agent'] = USER_AGENT
    return asked


def input_mirror():
    """The input mirror's base address, or '' when HERMITBOX_INPUT_MIRROR turns it off."""
    return os.environ.get('HERMITBOX_INPUT_MIRROR', INPUT_MIRROR).rstrip('/')


def sources(url, sha256=None, mirrors=()):
    """The order a pinned input is read from: the input mirror's copy of sha256, url, mirrors.

    Without a digest, or with the mirror turned off, the input mirror is left out.
    """
    if sha256 is not None and not SHA256.fullmatch(sha256):
        raise ValueError(f'Not a lowercase SHA-256 digest: {sha256!r}')
    base = input_mirror()
    mirrored = [f'{base}/sha256/{sha256}'] if base and sha256 is not None else []
    return [*mirrored, url, *mirrors]


class _Digesting:
    """A response whose bytes are hashed as consume reads them."""

    def __init__(self, response):
        self._response = response
        self.sha256 = hashlib.sha256()

    def read(self, *size):
        data = self._response.read(*size)
        self.sha256.update(data)
        return data

    def read1(self, *size):
        data = self._response.read1(*size)
        self.sha256.update(data)
        return data

    def readinto(self, buffer):
        count = self._response.readinto(buffer)
        self.sha256.update(memoryview(buffer)[:count])
        return count

    def __getattr__(self, name):
        return getattr(self._response, name)


def _from_input_mirror(address, sha256, consume, open_response, headers):
    """(True, consume(response)) when the mirror served exactly sha256's bytes, else (False, None).

    The mirror is untrusted: a refusal, an error or other bytes all move on to the pinned address.
    """
    global _mirror_unreachable
    if _mirror_unreachable:
        return False, None
    # No credential meant for an origin goes to the mirror.
    asked = {name: value for name, value in identified(headers).items() if name.lower() != 'authorization'}
    try:
        response = open_response(urllib.request.Request(address, headers=asked), timeout=MIRROR_TIMEOUT)
    except urllib.error.HTTPError as error:
        error.close()
        if error.code != HTTPStatus.NOT_FOUND:
            print(f'Input mirror refused: {address}: {error}', file=sys.stderr, flush=True)
        return False, None
    except NETWORK_ERRORS as error:
        _mirror_unreachable = True
        print(f'Input mirror unreachable, reading upstream: {address}: {error}', file=sys.stderr, flush=True)
        return False, None
    except Exception as error:  # A caller's opener refusing the mirror's answer, such as a redirect.
        print(f'Input mirror skipped: {address}: {error}', file=sys.stderr, flush=True)
        return False, None
    try:
        with response:
            digesting = _Digesting(response)
            result = consume(digesting)
            if digesting.sha256.hexdigest() != sha256:
                raise ValueError('Input mirror served other bytes than its digest names')
            return True, result
    except Exception as error:  # Whatever the mirror sent, the pinned address decides next.
        print(f'Input mirror skipped: {address}: {error}', file=sys.stderr, flush=True)
        return False, None


def request(url, consume, mirrors=(), opener=None, headers=None, sha256=None):
    """Return consume(response) for url, or for a mirror's copy, trying again within the budget.

    Every attempt gets a fresh response, and consume must refuse incomplete or other bytes. With
    sha256, the input mirror's copy is tried once first (sources). A refusal of the pinned address
    itself fails at once; a mirror that refuses is left out.
    """
    open_response = urllib.request.urlopen if opener is None else opener.open
    mirrors = tuple(mirrors)
    candidates = sources(url, sha256, mirrors)
    if len(candidates) > 1 + len(mirrors):
        found, result = _from_input_mirror(candidates.pop(0), sha256, consume, open_response, headers)
        if found:
            return result
    deadline = time.monotonic() + RETRY_BUDGET
    wait = FIRST_RETRY_WAIT
    failure = TimeoutError('Archive download retry budget exhausted')
    attempted = False
    while True:
        for address in list(candidates):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise failure
            asked = identified(headers)
            if attempted:
                asked['Cache-Control'] = 'no-cache'  # A cache in between may keep a failed answer.
            attempted = True
            try:
                with open_response(urllib.request.Request(address, headers=asked),
                                   timeout=min(REQUEST_TIMEOUT, remaining)) as response:
                    return consume(response)
            except NETWORK_ERRORS as error:
                if isinstance(error, urllib.error.HTTPError):
                    error.close()  # Its body is an error page, never read.
                print(f'Download failed: {address}: {error}', file=sys.stderr, flush=True)
                if transient(error):
                    failure = error
                elif address == url:
                    raise
                else:
                    candidates.remove(address)
        if time.monotonic() + wait > deadline:
            raise failure
        print(f'Trying again in {wait:g} s', file=sys.stderr, flush=True)
        time.sleep(wait)
        wait = min(2 * wait, LONGEST_RETRY_WAIT)
