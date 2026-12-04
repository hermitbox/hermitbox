#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Content-addressed cache for large build outputs behind cache.hbx.sh (R2).

Stores and retrieves multi-hundred-MB build artifacts (process-tools, process-tools-sources,
vm-artifacts, vm-upstream, debug-daemon, template-images) keyed by a deterministic SHA-256 of their
exact repository inputs, splitting large files into 64 MiB SHA-256-verified chunks under
`/builds/chunks/<sha256>` and publishing a manifest under `/builds/manifests/<kind>/<input-hash>.json`.

Version fields in workspace manifests and lockfiles are normalized for artifacts whose bytes do not
embed the release version (`process-tools`, `process-tools-sources`, `vm-artifacts`, `vm-upstream`,
`template-images`) so a version-only release bump reuses them and fills in the versioned release
download URL via `set-url` at release time.

Only trusted main runs write (exchanging GitHub Actions OIDC at `/token` for a short-lived session
token). Any reader verifies every chunk SHA-256 and every reassembled file SHA-256 against the
manifest, and falls back to a local build on miss or corruption.

Not for pinned upstream inputs (scripts/mirror-inputs.py) or release signing.

    scripts/build-artifact-cache.py hash <kind>
    scripts/build-artifact-cache.py fetch <kind> <dest-dir> [--wait-seconds N]
    scripts/build-artifact-cache.py publish <kind> <file>...
    scripts/build-artifact-cache.py set-url <src> <dest> <url> [--mode OCTAL]
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import datetime
import hashlib
from http import HTTPStatus
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REPOSITORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY / 'templates'))
import archive_retry  # noqa: E402

CHUNK_BYTES = 64 * 1024 * 1024
REQUEST_TIMEOUT = datetime.timedelta(minutes=3).total_seconds()
PARALLEL_TRANSFERS = 4

VERSIONED_MANIFEST_FILES = ('Cargo.toml', 'Cargo.lock', 'vm-image/Cargo.lock', 'agent/openapi.json')

# Exact repository paths whose bytes determine each artifact kind's outputs.
# process-tools, process-tools-sources, vm-artifacts, vm-upstream, and template-images normalize
# version fields so a version-only bump reuses them verbatim and stamps the versioned release URL
# at release time via `set-url`. debug-daemon embeds CARGO_PKG_VERSION so it keeps real manifests.
INPUT_SPECS = {
    'process-tools-sources': {
        'paths': [
            'templates/process-tools',
            'templates/archive_retry.py',
            'templates/desktop',
            'templates/python-interpreter',
            'templates/node-interpreter',
            'LICENSE.md',
            'LICENSES',
            'scripts/build-artifact-cache.py',
        ],
        'include_version': False,
        'normalize_version': False,
    },
    'process-tools': {
        'paths': [
            'templates/process-tools',
            'templates/archive_retry.py',
            'templates/desktop',
            'templates/python-interpreter',
            'templates/node-interpreter',
            'LICENSE.md',
            'LICENSES',
            'scripts/build-artifact-cache.py',
        ],
        'include_version': False,
        'normalize_version': False,
    },
    'vm-upstream': {
        'paths': [
            'templates/vm-tools',
            'templates/archive_retry.py',
            'templates/archive_retry_test.py',
            'scripts/build-artifact-cache.py',
        ],
        'include_version': False,
        'normalize_version': False,
    },
    'vm-artifacts': {
        'paths': [
            'templates/vm-tools',
            'templates/process-tools/package.py',
            'templates/process-tools/compatibility.json',
            'templates/process-tools/browser/protocol.json',
            'templates/process-tools/desktop/protocol.json',
            'templates/process-tools/desktop-full.json',
            'templates/archive_retry.py',
            'templates/archive_retry_test.py',
            'vm-image',
            'src',
            'agent',
            'bpf/network.bpf.o',
            'deploy/vm',
            'deploy/agentos.json',
            'deploy/daemon.json',
            'deploy/hermitboxd.service',
            'deploy/hermitboxd-vm-worker.service',
            'deploy/release-keys.pem',
            'Cargo.toml',
            'Cargo.lock',
            'rust-toolchain.toml',
            'LICENSE.md',
            'LICENSES',
            'scripts/build-artifact-cache.py',
        ],
        'include_version': False,
        'normalize_version': True,
    },
    'debug-daemon': {
        'paths': [
            'Cargo.toml',
            'Cargo.lock',
            'rust-toolchain.toml',
            'src',
            'agent',
            'bpf/network.bpf.o',
            'templates/process-tools/compatibility.json',
            'templates/process-tools/browser/protocol.json',
            'templates/process-tools/desktop/protocol.json',
            'templates/process-tools/desktop-full.json',
            'deploy/agentos.json',
            'deploy/daemon.json',
            'deploy/hermitboxd.service',
            'deploy/hermitboxd-vm-worker.service',
            'deploy/release-keys.pem',
            'scripts/build-artifact-cache.py',
        ],
        'include_version': False,
        'normalize_version': False,
    },
    'template-images': {
        'paths': [
            'templates/native-tools',
            'templates/desktop',
            'templates/browser',
            'templates/python-interpreter',
            'templates/node-interpreter',
            'templates/archive_retry.py',
            'scripts/build-artifact-cache.py',
        ],
        'include_version': False,
        'normalize_version': False,
    },
}


def warn(message: str) -> None:
    print(f'::warning title=Build artifact cache::{message}', flush=True)


def file_sha256(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def normalize_versioned_manifest(rel: str, raw: bytes) -> bytes:
    if rel not in VERSIONED_MANIFEST_FILES:
        return raw
    text = raw.decode('utf-8')
    if rel == 'Cargo.toml':
        text = re.sub(
            r'(?m)^(\[workspace\.package\]\nversion = )"[^"\n]+"$',
            r'\1"0.0.0"',
            text,
        )
        text = re.sub(
            r'(?m)^(hermitbox-agent = \{[^}\n]*), version = "[^"\n]+"',
            r'\1',
            text,
        )
    elif rel == 'agent/openapi.json':
        text = re.sub(
            r'(?m)^(  "info": \{\n    "title": "hermitbox sandbox agent",\n    "version": )"[^"\n]+"(\n  \})',
            r'\1"0.0.0"\2',
            text,
        )
    else:
        text = re.sub(
            r'(?m)^(name = "(?:hermitboxd|hermitbox-agent)"\nversion = )"[^"\n]+"$',
            r'\1"0.0.0"',
            text,
        )
    return text.encode('utf-8')


def workspace_version(repo: Path) -> str:
    import tomllib
    with (repo / 'Cargo.toml').open('rb') as stream:
        return tomllib.load(stream)['workspace']['package']['version']


def tracked_files(repo: Path, paths: list[str]) -> list[str]:
    result = subprocess.run(
        ['git', 'ls-files', '-z', '--', *paths],
        cwd=repo,
        capture_output=True,
        check=True,
    )
    return sorted(p for p in result.stdout.decode('utf-8').split('\0') if p)


def compute_input_hash(kind: str, repo: Path = REPOSITORY) -> str:
    if kind not in INPUT_SPECS:
        raise ValueError(f'Unknown build artifact kind: {kind}')
    spec = INPUT_SPECS[kind]
    hasher = hashlib.sha256()
    hasher.update(f'hermitbox-build-cache-v1\nkind={kind}\n'.encode('utf-8'))
    if spec.get('include_version'):
        hasher.update(f'version={workspace_version(repo)}\n'.encode('utf-8'))
    files = tracked_files(repo, spec['paths'])
    if not files:
        raise RuntimeError(f'No tracked files matched inputs for {kind}')
    for rel in files:
        full = repo / rel
        if not full.exists():
            continue
        if full.is_symlink():
            target = os.readlink(full)
            hasher.update(f'L {rel} -> {target}\n'.encode('utf-8'))
        elif full.is_file():
            mode = '100755' if os.access(full, os.X_OK) else '100644'
            if spec.get('normalize_version') and rel in VERSIONED_MANIFEST_FILES:
                digest = hashlib.sha256(normalize_versioned_manifest(rel, full.read_bytes())).hexdigest()
            else:
                digest = file_sha256(full)
            hasher.update(f'F {mode} {rel} {digest}\n'.encode('utf-8'))
    return hasher.hexdigest()


def exchange_session_token(base: str, environ=os.environ) -> str | None:
    existing = environ.get('HERMITBOX_CACHE_SESSION')
    if existing:
        return existing
    url = environ.get('ACTIONS_ID_TOKEN_REQUEST_URL')
    bearer = environ.get('ACTIONS_ID_TOKEN_REQUEST_TOKEN')
    if not url or not bearer:
        return None
    separator = '&' if urllib.parse.urlsplit(url).query else '?'
    address = f'{url}{separator}audience={urllib.parse.quote(base, safe="")}'
    req = urllib.request.Request(
        address, headers=archive_retry.identified({'Authorization': f'bearer {bearer}'})
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
        oidc_jwt = json.load(resp)['value']
    token_req = urllib.request.Request(
        f'{base}/token',
        data=b'',
        method='POST',
        headers=archive_retry.identified({'Authorization': f'Bearer {oidc_jwt}'}),
    )
    with urllib.request.urlopen(token_req, timeout=REQUEST_TIMEOUT) as resp:
        data = json.load(resp)
        token = data['token']
        print(f'::add-mask::{token}', flush=True)
        return token


def retry_io(fn):
    for delay in (2, 5, 0):
        try:
            return fn()
        except urllib.error.HTTPError as error:
            if error.code < 500 and error.code != HTTPStatus.TOO_MANY_REQUESTS:
                raise
            if delay == 0:
                raise
            error.close()
            time.sleep(delay)
        except OSError:
            if delay == 0:
                raise
            time.sleep(delay)


def chunk_exists(base: str, digest: str) -> bool:
    def _head():
        req = urllib.request.Request(
            f'{base}/builds/chunks/{digest}',
            method='HEAD',
            headers=archive_retry.identified(),
        )
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT):
                return True
        except urllib.error.HTTPError as error:
            error.close()
            if error.code == HTTPStatus.NOT_FOUND:
                return False
            raise
    return retry_io(_head)


def upload_chunk(base: str, digest: str, payload: bytes, token: str) -> None:
    if chunk_exists(base, digest):
        return

    def _put():
        req = urllib.request.Request(
            f'{base}/builds/chunks/{digest}',
            data=payload,
            method='PUT',
            headers=archive_retry.identified({
                'Authorization': f'Bearer {token}',
                'Content-Length': str(len(payload)),
                'Content-Type': 'application/octet-stream',
            }),
        )
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT):
            pass

    retry_io(_put)


def download_chunk(base: str, digest: str, expected_bytes: int, dest: Path) -> None:
    def _get():
        req = urllib.request.Request(
            f'{base}/builds/chunks/{digest}',
            method='GET',
            headers=archive_retry.identified(),
        )
        hasher = hashlib.sha256()
        seen = 0
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            with dest.open('wb') as out:
                while True:
                    block = resp.read(1024 * 1024)
                    if not block:
                        break
                    hasher.update(block)
                    seen += len(block)
                    out.write(block)
        if seen != expected_bytes or hasher.hexdigest() != digest:
            dest.unlink(missing_ok=True)
            raise ValueError(
                f'Chunk {digest} failed verification (got {seen} bytes, sha256={hasher.hexdigest()})'
            )

    retry_io(_get)


def publish_files(base: str, kind: str, input_hash: str, files: list[Path], token: str) -> dict:
    manifest_files = []
    uploaded: set[str] = set()
    # Keep at most PARALLEL_TRANSFERS chunks in memory at once so multi-GB archives stay bounded.
    with ThreadPoolExecutor(max_workers=PARALLEL_TRANSFERS) as pool:
        in_flight = []
        for path in files:
            full_hasher = hashlib.sha256()
            total = 0
            chunks = []
            with path.open('rb') as stream:
                while True:
                    data = stream.read(CHUNK_BYTES)
                    if not data:
                        break
                    full_hasher.update(data)
                    total += len(data)
                    chunk_digest = hashlib.sha256(data).hexdigest()
                    chunks.append({'sha256': chunk_digest, 'bytes': len(data)})
                    if chunk_digest not in uploaded:
                        uploaded.add(chunk_digest)
                        in_flight.append(pool.submit(upload_chunk, base, chunk_digest, data, token))
                        if len(in_flight) >= PARALLEL_TRANSFERS:
                            in_flight.pop(0).result()
            manifest_files.append({
                'name': path.name,
                'sha256': full_hasher.hexdigest(),
                'bytes': total,
                'chunks': chunks,
            })
        for future in in_flight:
            future.result()

    manifest = {
        'version': 1,
        'kind': kind,
        'inputHash': input_hash,
        'files': manifest_files,
    }
    encoded = (json.dumps(manifest, indent=2) + '\n').encode('utf-8')

    def _put_manifest():
        req = urllib.request.Request(
            f'{base}/builds/manifests/{kind}/{input_hash}.json',
            data=encoded,
            method='PUT',
            headers=archive_retry.identified({
                'Authorization': f'Bearer {token}',
                'Content-Length': str(len(encoded)),
                'Content-Type': 'application/json',
            }),
        )
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT):
            pass

    retry_io(_put_manifest)
    return manifest


def fetch_manifest(base: str, kind: str, input_hash: str) -> dict | None:
    def _get():
        req = urllib.request.Request(
            f'{base}/builds/manifests/{kind}/{input_hash}.json',
            method='GET',
            headers=archive_retry.identified(),
        )
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as error:
            error.close()
            if error.code == HTTPStatus.NOT_FOUND:
                return None
            raise

    doc = retry_io(_get)
    if doc is None:
        return None
    if doc.get('version') != 1 or doc.get('kind') != kind or doc.get('inputHash') != input_hash:
        raise ValueError('Manifest header does not match requested key')
    return doc


def fetch_files(
    base: str,
    kind: str,
    input_hash: str,
    dest_dir: Path,
    wait_seconds: int = 0,
    only_names: set[str] | None = None,
) -> bool:
    deadline = time.monotonic() + max(0, wait_seconds)
    manifest = None
    while True:
        manifest = fetch_manifest(base, kind, input_hash)
        if manifest is not None or time.monotonic() >= deadline:
            break
        print(f'Waiting for {kind} ({input_hash[:12]}) in build cache...', flush=True)
        time.sleep(min(15, max(1, deadline - time.monotonic())))
    if manifest is None:
        return False

    entries = manifest['files']
    if only_names:
        entries = [entry for entry in entries if entry['name'] in only_names]
        found_names = {entry['name'] for entry in entries}
        missing = sorted(only_names - found_names)
        if missing:
            raise ValueError(f'Manifest missing requested files: {", ".join(missing)}')

    dest_dir.mkdir(parents=True, exist_ok=True)
    chunk_dir = dest_dir / '.chunks'
    chunk_dir.mkdir(parents=True, exist_ok=True)
    try:
        unique_chunks: dict[str, int] = {}
        for entry in entries:
            for chunk in entry['chunks']:
                unique_chunks[chunk['sha256']] = chunk['bytes']

        def _get(item: tuple[str, int]) -> None:
            digest, size = item
            download_chunk(base, digest, size, chunk_dir / digest)

        with ThreadPoolExecutor(max_workers=PARALLEL_TRANSFERS) as pool:
            list(pool.map(_get, unique_chunks.items()))

        for entry in entries:
            name = entry['name']
            if '/' in name or '..' in name:
                raise ValueError(f'Unsafe filename in manifest: {name}')
            out_path = dest_dir / name
            hasher = hashlib.sha256()
            written = 0
            with out_path.open('wb') as out:
                for chunk in entry['chunks']:
                    with (chunk_dir / chunk['sha256']).open('rb') as src:
                        while True:
                            buf = src.read(1024 * 1024)
                            if not buf:
                                break
                            hasher.update(buf)
                            written += len(buf)
                            out.write(buf)
            if written != entry['bytes'] or hasher.hexdigest() != entry['sha256']:
                out_path.unlink(missing_ok=True)
                raise ValueError(f'Assembled {name} failed digest check')
    finally:
        for child in chunk_dir.glob('*'):
            child.unlink(missing_ok=True)
        chunk_dir.rmdir()
    return True


def write_binding(kind: str, input_hash: str, output_path: Path, files: list[Path]) -> dict:
    file_digests: dict[str, str] = {}
    for path in files:
        if path.name in file_digests:
            raise ValueError(f'Duplicate filename in binding: {path.name}')
        file_digests[path.name] = file_sha256(path)
    binding = {
        'version': 1,
        'kind': kind,
        'inputHash': input_hash,
        'files': dict(sorted(file_digests.items())),
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(binding, indent=2, sort_keys=True) + '\n', encoding='utf-8')
    return binding


def verify_binding(kind: str, expected_input_hash: str, binding_path: Path, files: list[Path]) -> None:
    binding = json.loads(binding_path.read_text(encoding='utf-8'))
    if binding.get('version') != 1:
        raise ValueError(f'Unsupported binding version: {binding.get("version")!r}')
    if binding.get('kind') != kind:
        raise ValueError(f'Binding kind mismatch: expected {kind}, got {binding.get("kind")!r}')
    if binding.get('inputHash') != expected_input_hash:
        raise ValueError(
            f'Binding inputHash mismatch for {kind}: expected {expected_input_hash}, got {binding.get("inputHash")!r}'
        )
    expected_files = binding.get('files')
    if not isinstance(expected_files, dict) or not expected_files:
        raise ValueError('Binding lists no files')
    for path in files:
        expected = expected_files.get(path.name)
        if not isinstance(expected, str):
            raise ValueError(f'File {path.name} is absent from attested binding')
        actual = file_sha256(path)
        if actual != expected:
            raise ValueError(f'File {path.name} SHA-256 mismatch against attested binding: {actual} != {expected}')


HEX64 = re.compile(r'^[0-9a-f]{64}$')


def set_descriptor_url(src: Path, dest: Path, url: str, mode: int | None = None) -> dict:
    if not isinstance(url, str) or not url.startswith('https://'):
        raise ValueError(f'Descriptor url must start with https://, got {url!r}')
    descriptor = json.loads(src.read_text(encoding='utf-8'))
    if not isinstance(descriptor, dict):
        raise ValueError('Descriptor JSON must be an object')
    existing_url = descriptor.get('url')
    if not isinstance(existing_url, str) or not existing_url.startswith('https://'):
        raise ValueError(f'Existing descriptor url must start with https://, got {existing_url!r}')
    for field in ('sha256', 'manifest_sha256'):
        val = descriptor.get(field)
        if not isinstance(val, str) or not HEX64.fullmatch(val):
            raise ValueError(f'Descriptor {field} must be a 64-character hex digest, got {val!r}')
    for field in ('bytes', 'unpacked_bytes', 'entries'):
        val = descriptor.get(field)
        if isinstance(val, bool) or not isinstance(val, int) or val <= 0:
            raise ValueError(f'Descriptor {field} must be a positive integer, got {val!r}')
    updated = dict(descriptor)
    updated['url'] = url
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and (dest.stat().st_mode & 0o222) == 0:
        dest.chmod(0o644)
    dest.write_text(json.dumps(updated, indent=2) + '\n', encoding='utf-8')
    if mode is not None:
        dest.chmod(mode)
    return updated


def main(argv: list[str] | None = None, environ=os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    p_hash = sub.add_parser('hash')
    p_hash.add_argument('kind', choices=sorted(INPUT_SPECS))

    p_fetch = sub.add_parser('fetch')
    p_fetch.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_fetch.add_argument('dest', type=Path)
    p_fetch.add_argument('--wait-seconds', type=int, default=0)
    p_fetch.add_argument('--only', action='append', default=[], help='Fetch only the named file(s)')

    p_pub = sub.add_parser('publish')
    p_pub.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_pub.add_argument('files', type=Path, nargs='+')

    p_wb = sub.add_parser('write-binding')
    p_wb.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_wb.add_argument('output', type=Path)
    p_wb.add_argument('files', type=Path, nargs='+')

    p_vb = sub.add_parser('verify-binding')
    p_vb.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_vb.add_argument('binding', type=Path)
    p_vb.add_argument('files', type=Path, nargs='+')

    p_url = sub.add_parser('set-url')
    p_url.add_argument('src', type=Path)
    p_url.add_argument('dest', type=Path)
    p_url.add_argument('url')
    p_url.add_argument('--mode', type=lambda s: int(s, 8), default=None)

    args = parser.parse_args(argv)
    if args.command == 'set-url':
        set_descriptor_url(args.src, args.dest, args.url, args.mode)
        return 0

    input_hash = compute_input_hash(args.kind)
    if args.command == 'hash':
        print(input_hash)
        return 0

    if args.command == 'write-binding':
        write_binding(args.kind, input_hash, args.output, args.files)
        return 0

    if args.command == 'verify-binding':
        verify_binding(args.kind, input_hash, args.binding, args.files)
        return 0

    base = environ.get('HERMITBOX_BUILD_CACHE', archive_retry.INPUT_MIRROR).rstrip('/')
    if not base:
        print('Build artifact cache disabled', flush=True)
        return 1 if args.command == 'fetch' else 0

    if args.command == 'fetch':
        if environ.get('HERMITBOX_BUILD_CACHE_REFRESH') == '1':
            print(f'Build cache refresh requested for {args.kind} ({input_hash[:12]})', flush=True)
            return 1
        try:
            only = set(args.only) if args.only else None
            hit = fetch_files(base, args.kind, input_hash, args.dest, args.wait_seconds, only)
            print(f'Build cache {args.kind} ({input_hash[:12]}): {"HIT" if hit else "MISS"}', flush=True)
            return 0 if hit else 1
        except Exception as error:
            warn(f'Fetch failed for {args.kind} ({input_hash[:12]}): {error}')
            return 1

    if args.command == 'publish':
        try:
            token = exchange_session_token(base, environ)
            if not token:
                print('No OIDC token available; skipping build cache publish', flush=True)
                return 0
            publish_files(base, args.kind, input_hash, args.files, token)
            print(f'Published {args.kind} ({input_hash[:12]}) to build cache', flush=True)
        except Exception as error:
            warn(f'Publish failed for {args.kind} ({input_hash[:12]}): {error}')
        return 0

    return 2


if __name__ == '__main__':
    sys.exit(main())
