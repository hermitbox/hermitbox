#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Disposable fixture inside the release image's default Docker profile. Preparation runs as
# root; installation and both SDKs run as a fresh ordinary account without any engine socket.
set -euo pipefail
cd /test
useradd --create-home --shell /bin/bash hermitboxtools
cp -a sdk/python /home/hermitboxtools/sdk-source
chown -R hermitboxtools:hermitboxtools /home/hermitboxtools/sdk-source
python3 deploy/tool-artifact-server.py --directory /native-artifacts \
  --certificate /fixture-trust/server.crt --key /fixture-trust/server.key > /home/hermitboxtools/native-artifact-server.log 2>&1 &
hermitbox_container_tls=$!
python3 -m http.server 9876 --bind 127.0.0.1 --directory /artifacts > /home/hermitboxtools/native-release-server.log 2>&1 &
hermitbox_container_http=$!
trap 'kill "$hermitbox_container_tls" "$hermitbox_container_http"; wait "$hermitbox_container_tls" "$hermitbox_container_http" || true' EXIT
curl --retry 5 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:9876/install.sh > /dev/null
curl --retry 5 --retry-connrefused --retry-delay 1 --head -fsS https://127.0.0.1:9877/hermitbox-process-tools-linux-x64.tar.gz > /dev/null
su -s /bin/bash hermitboxtools -c 'cd /test; env -i HOME=/home/hermitboxtools PATH=/usr/local/bin:/usr/bin:/bin HERMITBOX_NATIVE_ACCEPTANCE_BIN=/test/acceptance HERMITBOX_NATIVE_BROWSER=off /bin/sh deploy/native-user-acceptance.sh'
