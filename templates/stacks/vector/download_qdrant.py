# SPDX-License-Identifier: Apache-2.0
"""Check Qdrant's release archive and publish its single executable."""
import hashlib
import os
import platform
import shutil
import tarfile
import tempfile
import urllib.request
from pathlib import Path

checksums = {
    "x86_64": "7c3e956b97830a9faa6391540330380c2fa4aa2f92df99bd8d1880a703b922af",
    "aarch64": "c0c16a08440213b89facfbd2dd3cf4cd6fa222c1260b057a0ea77b41a75774c0",
}
arch = platform.machine()
digest = checksums[arch]
root = Path(".hermitbox/bin")
root.mkdir(parents=True, exist_ok=True)
url = f"https://github.com/qdrant/qdrant/releases/download/v1.20.2/qdrant-{arch}-unknown-linux-musl.tar.gz"
with tempfile.TemporaryDirectory(dir=root) as work:
    archive = Path(work) / "release"
    with urllib.request.urlopen(url, timeout=90) as response, archive.open("wb") as output:
        shutil.copyfileobj(response, output)
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("Qdrant release checksum mismatch")
    with tarfile.open(archive) as release:
        members = [member for member in release if member.isfile() and Path(member.name).name == "qdrant"]
        if len(members) != 1:
            raise ValueError("Qdrant release does not contain one executable")
        executable = Path(work) / "qdrant"
        with release.extractfile(members[0]) as source, executable.open("wb") as dest:
            shutil.copyfileobj(source, dest)
        executable.chmod(0o755)
        os.replace(executable, root / "qdrant")
