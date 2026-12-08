#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Content-addressed cache for large build outputs behind cache.hbx.sh (R2).

Stores and retrieves multi-hundred-MB build artifacts (process-tools, process-tools-sources,
vm-artifacts, vm-upstream, debug-daemon, template-images, host-bundle) keyed by a deterministic
SHA-256 of their exact repository inputs, splitting large files into 64 MiB SHA-256-verified
chunks under `/builds/chunks/<sha256>` and publishing a write-once manifest under
`/builds/manifests/<kind>/<input-hash>.json`. Once published, a manifest for `(kind, input-hash)` is
immutable: `publish` keeps the existing manifest rather than overwriting it so refresh rebuilds
cannot race concurrent readers.

Version fields in workspace manifests and lockfiles are normalized for artifacts whose bytes do not
embed the release version (`process-tools`, `process-tools-sources`, `vm-artifacts`, `vm-upstream`,
`template-images`) so a version-only release bump reuses them and fills in the versioned release
download URL via `set-url` at release time.

Only trusted main runs write (exchanging GitHub Actions OIDC at `/token` for a short-lived session
token). Any reader verifies every chunk SHA-256 and every reassembled file SHA-256 against the
manifest, and falls back to a local build on miss or corruption.

Not for pinned upstream inputs (scripts/mirror-inputs.py) or release signing.

    scripts/build-artifact-cache.py hash <kind> [--ref REF]
    scripts/build-artifact-cache.py fetch <kind> <dest-dir> [--wait-seconds N] [--ref REF]
    scripts/build-artifact-cache.py fetch-ancestor <kind> <dest-dir> [--max-commits N]
    scripts/build-artifact-cache.py publish <kind> <file>...
    scripts/build-artifact-cache.py write-binding <kind> <output> <file>...
    scripts/build-artifact-cache.py verify-binding <kind> <binding> <file>... [--ref REF]
    scripts/build-artifact-cache.py set-url <src> <dest> <url> [--mode OCTAL]
    scripts/build-artifact-cache.py stamp-archive <in> <out> <descriptor> --url URL --source-url URL
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import copy
import datetime
import gzip
import hashlib
import http.client
from http import HTTPStatus
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request

REPOSITORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY / 'templates'))
import archive_retry  # noqa: E402

CHUNK_BYTES = 64 * 1024 * 1024
REQUEST_TIMEOUT = datetime.timedelta(minutes=1).total_seconds()
PARALLEL_TRANSFERS = 4
DOWNLOAD_TRANSFERS = 4

VERSIONED_MANIFEST_FILES = ('Cargo.toml', 'Cargo.lock', 'vm-image/Cargo.lock', 'agent/openapi.json')

# Exact repository paths whose bytes determine each artifact kind's outputs.
# process-tools, process-tools-sources, vm-artifacts, vm-upstream, and template-images normalize
# version fields so a version-only bump reuses them verbatim and stamps the versioned release URL
# at release time via `set-url`. debug-daemon and host-bundle embed the release version so they
# keep the real manifests.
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
    'host-bundle': {
        'paths': [
            'Dockerfile',
            'Cargo.toml',
            'Cargo.lock',
            'rust-toolchain.toml',
            'src',
            'agent/Cargo.toml',
            'agent/src',
            'agent/openapi.json',
            'bpf/network.bpf.o',
            'package.json',
            'bun.lock',
            'control/package.json',
            'control/src',
            'control/tools',
            'control/openapi',
            'edge/package.json',
            'edge/src',
            'cli/package.json',
            'cli/src',
            # The CLI's brand reads the design system, and its example pack (cli/src/example-pack.ts)
            # packs examples/ with what they take from elsewhere.
            'site/public/design-system',
            'site/public/OFL-1.1.txt',
            'site/public/favicon.svg',
            'infra/cache/limits.json',
            'examples',
            'site/src/agent.ts',
            'sdk/typescript/package.json',
            'sdk/typescript/src',
            'integrations/rivet/package.json',
            'integrations/rivet/src',
            'integrations/celld/package.json',
            'integrations/celld/src',
            'integrations/postgres/package.json',
            'integrations/postgres',
            'integrations/cloudflare/package.json',
            'integrations/cloudflare',
            'openapi',
            'sdk/python/pyproject.toml',
            'sdk/rust/Cargo.toml',
            'templates/vm-tools/image-inputs.json',
            'templates/coding-agents/images.json',
            'templates/process-tools/compatibility.json',
            'templates/process-tools/browser/protocol.json',
            'templates/process-tools/desktop/protocol.json',
            'templates/process-tools/desktop-full.json',
            'templates/process-tools/artifacts.json',
            'templates/process-tools/artifacts-aarch64.json',
            'templates/process-tools/desktop-web.lock.json',
            'templates/process-tools/archive_inputs.py',
            'templates/process-tools/mirrors.json',
            'templates/process-tools/helpers.lock.json',
            'templates/process-tools/libraries.lock.json',
            'templates/process-tools/namespaces-aarch64.lock.json',
            'templates/desktop/jwm.xml',
            'templates/desktop/policy.py',
            'templates/desktop/web.py',
            'templates/archive_retry.py',
            'templates/stacks',
            'deploy/agentos.json',
            'deploy/agentos.NOTICE',
            'deploy/bundle.NOTICE',
            'deploy/bundle.py',
            'deploy/caddy.json',
            'deploy/daemon.json',
            'deploy/gvisor.json',
            'deploy/hermitboxd.service',
            'deploy/hermitboxd-vm-worker.service',
            'deploy/host-context.ts',
            'deploy/host-probe.ts',
            'deploy/image-network.ts',
            'deploy/image-state.ts',
            'deploy/image-tier.ts',
            'deploy/image.ts',
            'deploy/install.sh',
            'deploy/local-layout.ts',
            'deploy/namespace-helper.py',
            'deploy/notices',
            'deploy/platforms/cloudflare',
            'deploy/postgresql.json',
            'deploy/private-file.ts',
            'deploy/process-facts.py',
            'deploy/process-tools/process-tools.NOTICE',
            'deploy/release-keys.pem',
            'deploy/render-installer.sh',
            'deploy/supervisor-process.ts',
            'deploy/supervisor.ts',
            'deploy/vm/vm-bundle.NOTICE',
            'deploy/webpki-roots.NOTICE',
            'scripts/fetch-agentos.py',
            'scripts/build-artifact-cache.py',
            'LICENSE.md',
            'LICENSES',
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


def workspace_version(repo: Path, ref: str | None = None) -> str:
    import tomllib
    if ref is not None:
        raw = subprocess.check_output(
            ['git', 'show', f'{ref}:Cargo.toml'],
            cwd=repo,
        )
        return tomllib.loads(raw.decode('utf-8'))['workspace']['package']['version']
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


def resolve_ancestor_commit(repo: Path, ref: str) -> str:
    commit = subprocess.check_output(
        ['git', 'rev-parse', '--verify', f'{ref}^{{commit}}'],
        cwd=repo,
        text=True,
    ).strip()
    subprocess.run(
        ['git', 'merge-base', '--is-ancestor', commit, 'HEAD'],
        cwd=repo,
        check=True,
    )
    return commit


def tree_entries_at_ref(repo: Path, commit: str, paths: list[str]) -> tuple[bytes, list[tuple[str, str, str]]]:
    result = subprocess.run(
        ['git', 'ls-tree', '-r', '-z', commit, '--', *paths],
        cwd=repo,
        capture_output=True,
        check=True,
    )
    raw = result.stdout
    entries: list[tuple[str, str, str]] = []
    for record in raw.split(b'\0'):
        if not record:
            continue
        meta, rel_bytes = record.split(b'\t', 1)
        mode, obj_type, sha = meta.decode('utf-8').split(' ')
        if obj_type != 'blob':
            continue
        entries.append((rel_bytes.decode('utf-8'), mode, sha))
    entries.sort(key=lambda item: item[0])
    return raw, entries


def read_git_blobs(repo: Path, oids: list[str]) -> dict[str, bytes]:
    if not oids:
        return {}
    unique = list(dict.fromkeys(oids))
    with subprocess.Popen(
        ['git', 'cat-file', '--batch'],
        cwd=repo,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as proc:
        assert proc.stdin is not None and proc.stdout is not None
        try:
            payload = ('\n'.join(unique) + '\n').encode('utf-8')
            proc.stdin.write(payload)
            proc.stdin.close()
            blobs: dict[str, bytes] = {}
            for expected in unique:
                header = proc.stdout.readline().decode('utf-8').rstrip('\n')
                parts = header.split(' ')
                if len(parts) != 3 or parts[1] != 'blob':
                    proc.kill()
                    raise RuntimeError(f'Missing or invalid git blob {expected}: {header}')
                size = int(parts[2])
                data = proc.stdout.read(size)
                if len(data) != size:
                    proc.kill()
                    raise RuntimeError(f'Truncated git blob {expected}')
                if proc.stdout.read(1) != b'\n':
                    proc.kill()
                    raise RuntimeError(f'Malformed git cat-file record for {expected}')
                blobs[expected] = data
        finally:
            proc.stdout.close()
        if proc.wait() != 0:
            raise subprocess.CalledProcessError(proc.returncode, proc.args)
    return blobs


def compute_input_hash(
    kind: str,
    repo: Path = REPOSITORY,
    ref: str | None = None,
    tree_entries: list[tuple[str, str, str]] | None = None,
) -> str:
    if kind not in INPUT_SPECS:
        raise ValueError(f'Unknown build artifact kind: {kind}')
    spec = INPUT_SPECS[kind]
    hasher = hashlib.sha256()
    hasher.update(f'hermitbox-build-cache-v1\nkind={kind}\n'.encode('utf-8'))
    if ref is not None:
        commit = resolve_ancestor_commit(repo, ref)
        if spec.get('include_version'):
            hasher.update(f'version={workspace_version(repo, commit)}\n'.encode('utf-8'))
        entries = tree_entries if tree_entries is not None else tree_entries_at_ref(repo, commit, spec['paths'])[1]
        if not entries:
            raise RuntimeError(f'No tracked files matched inputs for {kind} at {ref}')
        blobs = read_git_blobs(repo, [sha for _, _, sha in entries])
        for rel, git_mode, sha in entries:
            raw = blobs[sha]
            if git_mode == '120000':
                target = raw.decode('utf-8')
                hasher.update(f'L {rel} -> {target}\n'.encode('utf-8'))
            else:
                mode = '100755' if git_mode == '100755' else '100644'
                data = normalize_versioned_manifest(rel, raw) if spec.get('normalize_version') else raw
                digest = hashlib.sha256(data).hexdigest()
                hasher.update(f'F {mode} {rel} {digest}\n'.encode('utf-8'))
        return hasher.hexdigest()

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


def fetch_ancestor_commit(
    base: str,
    kind: str,
    dest_dir: Path,
    repo: Path = REPOSITORY,
    max_commits: int = 100,
    only_names: set[str] | None = None,
) -> tuple[str, str] | None:
    if kind not in INPUT_SPECS:
        raise ValueError(f'Unknown build artifact kind: {kind}')
    spec = INPUT_SPECS[kind]
    commits = subprocess.check_output(
        ['git', 'rev-list', '--first-parent', '-n', str(max_commits), 'HEAD'],
        cwd=repo,
        text=True,
    ).splitlines()
    seen_trees: set[bytes] = set()
    seen_hashes: set[str] = set()
    for commit in commits:
        if not commit:
            continue
        raw_tree, entries = tree_entries_at_ref(repo, commit, spec['paths'])
        if not entries:
            continue
        tree_key = hashlib.sha256(raw_tree).digest()
        if spec.get('include_version'):
            tree_key += workspace_version(repo, commit).encode('utf-8')
        if tree_key in seen_trees:
            continue
        seen_trees.add(tree_key)
        input_hash = compute_input_hash(kind, repo, ref=commit, tree_entries=entries)
        if input_hash in seen_hashes:
            continue
        seen_hashes.add(input_hash)
        if fetch_files(base, kind, input_hash, dest_dir, only_names=only_names):
            return commit, input_hash
    return None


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
    for delay in (2, 5, 10, 0):
        try:
            return fn()
        except urllib.error.HTTPError as error:
            if not archive_retry.transient_status(error.code):
                raise
            if delay == 0:
                raise
            error.close()
            time.sleep(delay)
        except (OSError, http.client.HTTPException):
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
        declared_bytes: int | None = None
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
                declared = resp.headers.get('Content-Length')
                if declared is not None and declared.isdigit():
                    declared_bytes = int(declared)
                with dest.open('wb') as out:
                    while True:
                        block = resp.read(1024 * 1024)
                        if not block:
                            break
                        hasher.update(block)
                        seen += len(block)
                        out.write(block)
        except (OSError, http.client.HTTPException):
            dest.unlink(missing_ok=True)
            raise
        if (declared_bytes is not None and seen != declared_bytes) or (
            declared_bytes is None and seen != expected_bytes
        ):
            dest.unlink(missing_ok=True)
            raise ConnectionError(
                f'Chunk {digest} truncated (got {seen} of {expected_bytes} bytes, sha256={hasher.hexdigest()})'
            )
        if seen != expected_bytes or hasher.hexdigest() != digest:
            dest.unlink(missing_ok=True)
            raise ValueError(
                f'Chunk {digest} failed verification (got {seen} bytes, sha256={hasher.hexdigest()})'
            )

    retry_io(_get)


def publish_if_absent(
    base: str,
    kind: str,
    input_hash: str,
    files: list[Path],
    token: str,
) -> tuple[dict, bool]:
    existing = fetch_manifest(base, kind, input_hash)
    if existing is not None:
        return existing, False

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

    existing = fetch_manifest(base, kind, input_hash)
    if existing is not None:
        return existing, False

    manifest = {
        'version': 1,
        'kind': kind,
        'inputHash': input_hash,
        'files': manifest_files,
    }
    encoded = (json.dumps(manifest, indent=2) + '\n').encode('utf-8')

    def _put_manifest() -> bool:
        req = urllib.request.Request(
            f'{base}/builds/manifests/{kind}/{input_hash}.json',
            data=encoded,
            method='PUT',
            headers=archive_retry.identified({
                'Authorization': f'Bearer {token}',
                'Content-Length': str(len(encoded)),
                'Content-Type': 'application/json',
                'If-None-Match': '*',
            }),
        )
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT):
                return True
        except urllib.error.HTTPError as error:
            error.close()
            if error.code in (HTTPStatus.CONFLICT, HTTPStatus.PRECONDITION_FAILED):
                return False
            raise

    if retry_io(_put_manifest):
        return manifest, True
    existing = fetch_manifest(base, kind, input_hash)
    if existing is None:
        raise RuntimeError(
            f'Build cache refused manifest write for {kind} ({input_hash[:12]}) without an existing manifest'
        )
    return existing, existing == manifest


def publish_files(base: str, kind: str, input_hash: str, files: list[Path], token: str) -> dict:
    return publish_if_absent(base, kind, input_hash, files, token)[0]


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
    if (
        not isinstance(doc, dict)
        or doc.get('version') != 1
        or doc.get('kind') != kind
        or doc.get('inputHash') != input_hash
        or not isinstance(doc.get('files'), list)
        or not doc['files']
    ):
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

        with ThreadPoolExecutor(max_workers=DOWNLOAD_TRANSFERS) as pool:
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


def _validate_descriptor_fields(descriptor: dict) -> dict:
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
    return descriptor


def _write_descriptor(dest: Path, payload: dict, mode: int | None = None) -> dict:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and (dest.stat().st_mode & 0o222) == 0:
        dest.chmod(0o644)
    dest.write_text(json.dumps(payload, indent=2) + '\n', encoding='utf-8')
    if mode is not None:
        dest.chmod(mode)
    return payload


def set_descriptor_url(src: Path, dest: Path, url: str, mode: int | None = None) -> dict:
    if not isinstance(url, str) or not url.startswith('https://'):
        raise ValueError(f'Descriptor url must start with https://, got {url!r}')
    descriptor = _validate_descriptor_fields(json.loads(src.read_text(encoding='utf-8')))
    updated = dict(descriptor)
    updated['url'] = url
    return _write_descriptor(dest, updated, mode)


def _iter_gzip_tar_pass(archive_in: Path, handler):
    pigz = shutil.which('pigz')
    if pigz:
        proc = subprocess.Popen([pigz, '-dc', str(archive_in)], stdout=subprocess.PIPE)
        assert proc.stdout is not None
        try:
            with tarfile.open(fileobj=proc.stdout, mode='r|') as tin:
                handler(tin)
            while proc.stdout.read(65536):
                pass
        finally:
            proc.stdout.close()
        code = proc.wait()
        if code != 0:
            raise subprocess.CalledProcessError(code, proc.args)
    else:
        with gzip.open(archive_in, 'rb') as stream:
            with tarfile.open(fileobj=stream, mode='r|') as tin:
                handler(tin)


def _rewrite_gzip_tar(archive_in: Path, archive_out: Path, writer):
    pigz = shutil.which('pigz')
    archive_out.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = archive_out.with_name(f'.{archive_out.name}.tmp.{os.getpid()}')
    try:
        if pigz:
            with tmp_out.open('wb') as raw_out:
                proc = subprocess.Popen([pigz, '-6', '-n', '-c'], stdin=subprocess.PIPE, stdout=raw_out)
                assert proc.stdin is not None
                try:
                    with tarfile.open(fileobj=proc.stdin, mode='w|', format=tarfile.PAX_FORMAT) as tout:
                        _iter_gzip_tar_pass(archive_in, lambda tin: writer(tin, tout))
                finally:
                    proc.stdin.close()
                code = proc.wait()
                if code != 0:
                    raise subprocess.CalledProcessError(code, proc.args)
        else:
            with tmp_out.open('wb') as raw_out:
                with gzip.GzipFile(filename='', fileobj=raw_out, mode='wb', mtime=0, compresslevel=6) as gz_out:
                    with tarfile.open(fileobj=gz_out, mode='w|', format=tarfile.PAX_FORMAT) as tout:
                        _iter_gzip_tar_pass(archive_in, lambda tin: writer(tin, tout))
        os.replace(tmp_out, archive_out)
    except Exception:
        tmp_out.unlink(missing_ok=True)
        raise


def stamp_archive_urls(
    archive_in: Path,
    archive_out: Path,
    descriptor_out: Path,
    url: str,
    source_url: str,
    expected_descriptor: Path | None = None,
    mode: int | None = None,
) -> dict:
    for label, candidate in (('url', url), ('source_url', source_url)):
        if not isinstance(candidate, str) or not candidate.startswith('https://'):
            raise ValueError(f'{label} must start with https://, got {candidate!r}')
    if archive_in.resolve() == archive_out.resolve():
        raise ValueError('archive_in and archive_out must be distinct paths')

    old_manifest_bytes: bytes | None = None
    old_notice_bytes: bytes | None = None

    def _inspect(tin: tarfile.TarFile) -> None:
        nonlocal old_manifest_bytes, old_notice_bytes
        for member in tin:
            target_name = member.name.removeprefix('./')
            if target_name == 'manifest.json':
                if not member.isfile() or old_manifest_bytes is not None:
                    raise ValueError('Archive must contain exactly one regular manifest.json')
                stream = tin.extractfile(member)
                assert stream is not None
                old_manifest_bytes = stream.read()
            elif target_name == 'notices/source-distribution.json':
                if not member.isfile() or old_notice_bytes is not None:
                    raise ValueError('Archive must contain exactly one regular notices/source-distribution.json')
                stream = tin.extractfile(member)
                assert stream is not None
                old_notice_bytes = stream.read()

    _iter_gzip_tar_pass(archive_in, _inspect)
    if old_manifest_bytes is None or old_notice_bytes is None:
        raise ValueError('Archive missing manifest.json or notices/source-distribution.json')

    old_manifest_sha = hashlib.sha256(old_manifest_bytes).hexdigest()
    if expected_descriptor is not None:
        expected = _validate_descriptor_fields(json.loads(expected_descriptor.read_text(encoding='utf-8')))
        if expected['manifest_sha256'] != old_manifest_sha:
            raise ValueError(
                f'Archive manifest_sha256 mismatch: {old_manifest_sha} != {expected["manifest_sha256"]}'
            )
        if expected['bytes'] != archive_in.stat().st_size or expected['sha256'] != file_sha256(archive_in):
            raise ValueError('Archive digest or size differs from expected descriptor')

    manifest = json.loads(old_manifest_bytes.decode('utf-8'))
    notice = json.loads(old_notice_bytes.decode('utf-8'))
    if not isinstance(manifest, dict) or not isinstance(notice, dict):
        raise ValueError('Archive manifest.json and notices/source-distribution.json must be objects')
    matches = [
        entry
        for entry in manifest.get('files', [])
        if isinstance(entry, dict) and entry.get('path') == 'notices/source-distribution.json'
    ]
    if len(matches) != 1:
        raise ValueError(f'Expected 1 notices/source-distribution.json manifest entry, got {len(matches)}')
    notice_entry = matches[0]
    old_notice_sha = hashlib.sha256(old_notice_bytes).hexdigest()
    if notice_entry.get('sha256') != old_notice_sha:
        raise ValueError('Archive notices/source-distribution.json SHA-256 differs from manifest.json')
    if 'bytes' in notice_entry and notice_entry['bytes'] != len(old_notice_bytes):
        raise ValueError('Archive notices/source-distribution.json byte count differs from manifest.json')

    if isinstance(notice.get('distribution'), dict):
        old_url = notice['distribution'].get('url')
        if not isinstance(old_url, str) or not old_url.startswith('https://'):
            raise ValueError(f'Existing notice distribution.url must start with https://, got {old_url!r}')
        notice['distribution']['url'] = source_url
    elif isinstance(notice.get('url'), str):
        if not notice['url'].startswith('https://'):
            raise ValueError(f'Existing notice url must start with https://, got {notice["url"]!r}')
        notice['url'] = source_url
    else:
        raise ValueError('Unsupported notices/source-distribution.json schema')

    new_notice_bytes = (json.dumps(notice, indent=2) + '\n').encode('utf-8')
    notice_entry['sha256'] = hashlib.sha256(new_notice_bytes).hexdigest()
    if 'bytes' in notice_entry:
        notice_entry['bytes'] = len(new_notice_bytes)
    new_manifest_bytes = (json.dumps(manifest, indent=2) + '\n').encode('utf-8')

    entries = 0
    unpacked_bytes = 0

    def _stamp(tin: tarfile.TarFile, tout: tarfile.TarFile) -> None:
        nonlocal entries, unpacked_bytes
        for member in tin:
            target_name = member.name.removeprefix('./')
            out_info = copy.copy(member)
            out_info.uid = out_info.gid = out_info.mtime = 0
            out_info.uname = out_info.gname = ''
            pax = dict(member.pax_headers)
            pax.pop('size', None)
            out_info.pax_headers = pax
            if target_name == 'notices/source-distribution.json':
                out_info.size = len(new_notice_bytes)
                tout.addfile(out_info, io.BytesIO(new_notice_bytes))
            elif target_name == 'manifest.json':
                out_info.size = len(new_manifest_bytes)
                tout.addfile(out_info, io.BytesIO(new_manifest_bytes))
            elif member.isfile():
                src_member = tin.extractfile(member)
                assert src_member is not None
                tout.addfile(out_info, src_member)
            else:
                tout.addfile(out_info)
            entries += 1
            unpacked_bytes += out_info.size

    _rewrite_gzip_tar(archive_in, archive_out, _stamp)
    descriptor = {
        'url': url,
        'sha256': file_sha256(archive_out),
        'manifest_sha256': hashlib.sha256(new_manifest_bytes).hexdigest(),
        'bytes': archive_out.stat().st_size,
        'unpacked_bytes': unpacked_bytes,
        'entries': entries,
    }
    return _write_descriptor(descriptor_out, descriptor, mode)


def main(argv: list[str] | None = None, environ=os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    p_hash = sub.add_parser('hash')
    p_hash.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_hash.add_argument('--ref', default=None)

    p_fetch = sub.add_parser('fetch')
    p_fetch.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_fetch.add_argument('dest', type=Path)
    p_fetch.add_argument('--wait-seconds', type=int, default=0)
    p_fetch.add_argument('--only', action='append', default=[], help='Fetch only the named file(s)')
    p_fetch.add_argument('--ref', default=None)

    p_fa = sub.add_parser('fetch-ancestor')
    p_fa.add_argument('kind', choices=sorted(INPUT_SPECS))
    p_fa.add_argument('dest', type=Path)
    p_fa.add_argument('--max-commits', type=int, default=100)
    p_fa.add_argument('--only', action='append', default=[], help='Fetch only the named file(s)')
    p_fa.add_argument('--github-output', type=Path, default=None)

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
    p_vb.add_argument('--ref', default=None)

    p_url = sub.add_parser('set-url')
    p_url.add_argument('src', type=Path)
    p_url.add_argument('dest', type=Path)
    p_url.add_argument('url')
    p_url.add_argument('--mode', type=lambda s: int(s, 8), default=None)

    p_stamp = sub.add_parser('stamp-archive')
    p_stamp.add_argument('archive_in', type=Path)
    p_stamp.add_argument('archive_out', type=Path)
    p_stamp.add_argument('descriptor_out', type=Path)
    p_stamp.add_argument('--url', required=True)
    p_stamp.add_argument('--source-url', required=True)
    p_stamp.add_argument('--expected-descriptor', type=Path, default=None)
    p_stamp.add_argument('--mode', type=lambda s: int(s, 8), default=None)

    args = parser.parse_args(argv)
    if args.command == 'set-url':
        set_descriptor_url(args.src, args.dest, args.url, args.mode)
        return 0
    if args.command == 'stamp-archive':
        stamp_archive_urls(
            args.archive_in,
            args.archive_out,
            args.descriptor_out,
            args.url,
            args.source_url,
            args.expected_descriptor,
            args.mode,
        )
        return 0

    base = environ.get('HERMITBOX_BUILD_CACHE', archive_retry.INPUT_MIRROR).rstrip('/')
    if args.command == 'fetch-ancestor':
        if not base:
            print('Build artifact cache disabled', flush=True)
            return 1
        if environ.get('HERMITBOX_BUILD_CACHE_REFRESH') == '1':
            print(f'Build cache refresh requested for {args.kind}', flush=True)
            return 1
        try:
            only = set(args.only) if args.only else None
            matched = fetch_ancestor_commit(
                base,
                args.kind,
                args.dest,
                REPOSITORY,
                max_commits=args.max_commits,
                only_names=only,
            )
            if not matched:
                print(f'Build cache {args.kind} ancestor lookup: MISS', flush=True)
                return 1
            commit, input_hash = matched
            print(f'Build cache {args.kind} ancestor {commit[:12]} ({input_hash[:12]}): HIT', flush=True)
            if args.github_output is not None:
                with args.github_output.open('a', encoding='utf-8') as out:
                    out.write(f'ref={commit}\ninput_hash={input_hash}\n')
            return 0
        except Exception as error:
            warn(f'Ancestor fetch failed for {args.kind}: {error}')
            return 1

    input_hash = compute_input_hash(args.kind, REPOSITORY, ref=getattr(args, 'ref', None))
    if args.command == 'hash':
        print(input_hash)
        return 0

    if args.command == 'write-binding':
        write_binding(args.kind, input_hash, args.output, args.files)
        return 0

    if args.command == 'verify-binding':
        verify_binding(args.kind, input_hash, args.binding, args.files)
        return 0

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
            if fetch_manifest(base, args.kind, input_hash) is not None:
                print(f'Keeping existing {args.kind} ({input_hash[:12]}) in build cache', flush=True)
                return 0
            token = exchange_session_token(base, environ)
            if not token:
                print('No OIDC token available; skipping build cache publish', flush=True)
                return 0
            _, created = publish_if_absent(base, args.kind, input_hash, args.files, token)
            verb = 'Published' if created else 'Keeping existing'
            tail = 'to build cache' if created else 'in build cache'
            print(f'{verb} {args.kind} ({input_hash[:12]}) {tail}', flush=True)
        except Exception as error:
            warn(f'Publish failed for {args.kind} ({input_hash[:12]}): {error}')
        return 0

    return 2


if __name__ == '__main__':
    sys.exit(main())
