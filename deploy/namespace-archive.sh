#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# The server release's namespace helper asset, hermitbox-namespaces.tar.gz: the `namespaces` directory
# staged beside an agent (deploy/namespace-helper.py, the release image's /usr/local/lib/hermitbox),
# as root's and byte for byte reproducible. The server preset unpacks it beside its agent
# (cli/src/up-namespaces.ts).
#
#   sh deploy/namespace-archive.sh <directory-that-holds-namespaces> <archive>
set -eu
from=${1:?expected the directory that holds namespaces/}
archive=${2:?expected the archive to write}
[ -f "$from/namespaces/bin/bwrap" ] || { echo "$from holds no namespaces/bin/bwrap" >&2; exit 1; }
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$archive" -C "$from" namespaces
