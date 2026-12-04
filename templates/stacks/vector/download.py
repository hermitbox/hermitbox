# SPDX-License-Identifier: Apache-2.0
"""Check the database's pinned release archive and publish its single executable."""
import hashlib
import os
import platform
import shutil
import tarfile
import tempfile
import urllib.request
from pathlib import Path

import database

url, digest = database.archives[platform.machine()]
name = Path(database.command[0]).name
root = Path(".hermitbox/bin")
root.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(dir=root) as work:
    archive = Path(work) / "release"
    with urllib.request.urlopen(url, timeout=90) as response, archive.open("wb") as output:
        shutil.copyfileobj(response, output)
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"{name} release checksum mismatch")
    with tarfile.open(archive) as release:
        members = [member for member in release if member.isfile() and Path(member.name).name == name]
        if len(members) != 1:
            raise ValueError(f"{name} release does not contain one executable")
        executable = Path(work) / name
        with release.extractfile(members[0]) as source, executable.open("wb") as dest:
            shutil.copyfileobj(source, dest)
        executable.chmod(0o755)
        os.replace(executable, root / name)
