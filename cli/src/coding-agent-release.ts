// SPDX-License-Identifier: AGPL-3.0-only
/** Install a verified upstream Linux distribution inside the sandbox. Cursor needs its bundled Node runtime. */
export const installAgentRelease = String.raw`import hashlib, os, pathlib, platform, shutil, sys, tarfile, tempfile, urllib.request

kind, version, output = sys.argv[1:]
destination = pathlib.Path(output)
arch = platform.machine()
if kind == "crush":
    digest = {
        "x86_64": "7930cc14a2dec3a857ddd2070c863c1c5d7edb335d20cdfb65a5b44e62a0ca1e",
        "aarch64": "311e0a5b67e595ad2b6f2276181bcea78c396ac220541544fdd1b419c4ba62d1",
    }[arch]
    cpu = "arm64" if arch == "aarch64" else arch
    package = f"crush_{version.removeprefix('v')}_Linux_{cpu}"
    url = f"https://github.com/charmbracelet/crush/releases/download/{version}/{package}.tar.gz"
else:
    cpu, digest = {
        "x86_64": ("x64", "7663b1c5d1b56e095ef8e23bef38d66df6cfd665c4873470214e0e411f0f97b3"),
        "aarch64": ("arm64", "7b7dd0020fb9a2a9e1e7e3f39e2f9f512d1dd9577174ecda8aa82ac31dbc9565"),
    }[arch]
    url = f"https://downloads.cursor.com/lab/{version}/linux/{cpu}/agent-cli-package.tar.gz"

with tempfile.TemporaryFile() as data:
    request = urllib.request.Request(url, headers={"User-Agent": "hermitbox (coding agent installer)"})
    with urllib.request.urlopen(request, timeout=60) as response:
        shutil.copyfileobj(response, data)
    data.seek(0)
    if hashlib.file_digest(data, "sha256").hexdigest() != digest:
        raise ValueError("Release digest mismatch")
    data.seek(0)
    with tarfile.open(fileobj=data, mode="r:gz") as archive:
        if kind == "crush":
            member = archive.getmember(f"{package}/crush")
            if not member.isfile():
                raise ValueError("Missing Crush executable")
            with archive.extractfile(member) as src, destination.open("xb") as out:
                shutil.copyfileobj(src, out)
        else:
            root = destination.parent.parent / "cursor"
            root.mkdir(mode=0o700)
            for member in archive:
                path = pathlib.PurePosixPath(member.name)
                if not (member.isfile() or member.isdir()) or path.parts[:1] != ("dist-package",) or ".." in path.parts:
                    raise ValueError("Unexpected Cursor archive entry")
                archive.extract(member, path=root, filter="data")
            if not os.access(root / "dist-package/cursor-agent", os.X_OK):
                raise ValueError("Missing Cursor executable")
            with destination.open("x") as out:
                out.write('#!/bin/sh\nexec "$(dirname "$0")/../cursor/dist-package/cursor-agent" "$@"\n')
    destination.chmod(0o700)`
