#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run deploy/vm-installed-acceptance.ts as root against the server preset this disposable runner
# installed with sudo, on the node configuration exactly as the install wrote it. The credential
# is the one the install wrote for this user. Changes nothing on the host but the public-looking
# address of its own the firewall check needs (deploy/vm-host-public-address.sh), removed after.
set -euo pipefail
: "${HERMITBOX_PYTHON:?Name the Python that has the installed SDK}"
test "$(id -u)" -ne 0
failed() {
  echo 'Root VM acceptance failed; the node and VM worker journals end:' >&2
  sudo journalctl -u hermitboxd -u hermitboxd-vm-worker --no-pager -n 400 | tail -c 30000 >&2 || true
}
trap failed ERR
trap 'bash deploy/vm-host-public-address.sh down' EXIT
HERMITBOX_VM_HOST_PUBLIC_ADDRESS=$(bash deploy/vm-host-public-address.sh up)
HERMITBOX_API_KEY=$(hermitbox config key)
HERMITBOX_API_URL=$(python3 -c 'import json, pathlib; print(json.loads((pathlib.Path.home() / ".config/hermitbox/client.json").read_text())["url"])')
HERMITBOX_VM_INSTALLATION=server
export HERMITBOX_API_KEY HERMITBOX_API_URL HERMITBOX_VM_INSTALLATION HERMITBOX_VM_HOST_PUBLIC_ADDRESS
sudo --preserve-env=HERMITBOX_VM_INSTALLATION,HERMITBOX_API_URL,HERMITBOX_API_KEY,HERMITBOX_PYTHON,HERMITBOX_VM_HOST_PUBLIC_ADDRESS \
  "$(command -v bun)" deploy/vm-installed-acceptance.ts
echo 'root_installed_vm_acceptance=passed'
