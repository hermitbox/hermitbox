# SPDX-License-Identifier: AGPL-3.0-only
"""Verify official tool archives before delegating extraction to standard archive owners."""
import pathlib
import subprocess
import tempfile
import zipfile

import inputs

for artifact in inputs.ARTIFACTS:
    # The build cache the workflow filled (inputs.py), or the same retrieval for what it lacks.
    data = inputs.read(artifact, "/build-cache")
    with tempfile.NamedTemporaryFile() as archive:
        archive.write(data)
        archive.flush()
        if artifact["name"] == "mountpoint":
            # Keep the release's complete notices; fuse3 supplies the helper, audited libfuse2 the ABI.
            subprocess.run(["dpkg-deb", "--extract", archive.name, "/"], check=True)
            pathlib.Path("/usr/local/bin/mount-s3").symlink_to("/opt/aws/mountpoint-s3/bin/mount-s3")
            pathlib.Path("/usr/local/bin/fusermount").symlink_to("/bin/fusermount3")
            # Execute-only keeps the helper non-dumpable after exec, so sandbox commands of the
            # same uid cannot read the credentials in its /proc environ; hermitbox refuses it readable.
            pathlib.Path("/opt/aws/mountpoint-s3/bin/mount-s3").chmod(0o111)
        elif artifact["name"] == "rclone":
            with zipfile.ZipFile(archive.name) as zipped:
                binary = zipped.read("rclone-v1.76.0-linux-amd64/rclone")
            target = pathlib.Path("/usr/local/bin/rclone")
            target.write_bytes(binary)
            # Execute-only, like mount-s3: its /proc environ holds the mount's credentials.
            target.chmod(0o111)
        else:
            target = pathlib.Path("/opt/hermitbox/novnc")
            target.mkdir(parents=True, exist_ok=True)
            subprocess.run(["tar", "--extract", "--gzip", "--file", archive.name, "--strip-components=1", "--directory", str(target)], check=True)
