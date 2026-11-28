# SPDX-License-Identifier: Apache-2.0
"""Assemble the fork's immutable desktop controls and the existing noVNC/websockify components."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
from archive_retry import request
import zipfile

ROOT = Path(".hermitbox/desktop")
PINS = json.loads(Path(".desktop-inputs.json").read_text())
ARCH = subprocess.check_output(["dpkg", "--print-architecture"], text=True).strip()


def acquire(pin, folder):
    name = pin["url"].split("/")[-1]
    path = folder / name
    def save(response):
        with path.open("wb") as stream:
            shutil.copyfileobj(response, stream)

    request(pin["url"], save)
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != pin["sha256"]:
            raise ValueError(f"Unexpected SHA-256 for {name}")
    return path


def install():
    ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT) as temp:
        folder = Path(temp)
        with ThreadPoolExecutor(max_workers=4) as pool:
            archives = list(pool.map(lambda pin: acquire(pin, folder), PINS["debian"][ARCH]))
        library = ROOT / "debian"
        for archive in archives:
            subprocess.run(["dpkg-deb", "-x", archive, library], check=True)
        for name in ["xauth", "xdotool", "scrot", "jwm", "urxvt"]:
            wrapper = ROOT / "bin" / name
            wrapper.parent.mkdir(exist_ok=True)
            triple = {"amd64":"x86_64-linux-gnu", "arm64":"aarch64-linux-gnu"}[ARCH]
            libraries = (library / "usr/lib" / triple).resolve()
            wrapper.write_text("#!/bin/sh\n" + f'export LD_LIBRARY_PATH="{libraries}:{library.resolve()}/lib/{triple}"\n'
                               + f'export IMLIB2_LOADER_PATH="{libraries}/imlib2/loaders"\n'
                               + f'exec "{library.resolve()}/usr/bin/{name}" "$@"\n')
            wrapper.chmod(0o755)
        for component in PINS["web"]:
            archive = acquire(component, folder)
            if component["name"] == "novnc":
                with tarfile.open(archive) as package:
                    package.extractall(ROOT, filter="data")
            elif component["name"] == "websockify-wheel":
                with zipfile.ZipFile(archive) as package:
                    package.extractall(ROOT / "web-python")
            else:
                notices = ROOT / "notices"
                notices.mkdir(exist_ok=True)
                shutil.copyfile(archive, notices / "websockify-source.tar.gz")


if __name__ == "__main__":
    install()
