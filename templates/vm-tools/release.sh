#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Assemble the exact VM distribution proved by the VM workflow, without starting KVM,
# changing host policy, accessing signing material or publishing anything. Only its
# descriptor enters the signed host installation; large runtime/source assets stay lazy.
set -euo pipefail
: "${RUNNER_TEMP:?Provide a private VM build directory}"
: "${HERMITBOX_VM_RELEASE_BASE_URL:?Provide the exact release asset base URL}"
hermitbox_vm_destination=${1:?Name the release asset directory}
hermitbox_vm_recipe="$PWD/templates/vm-tools/build.sh"
export CGO_ENABLED=0 GOTOOLCHAIN=local
for hermitbox_vm_phase in inventory tools inspect filesystems; do
  bash "$hermitbox_vm_recipe" "$hermitbox_vm_phase"
done
(cd templates/vm-tools && bash "$hermitbox_vm_recipe" configurator)
(cd templates/vm-tools/network && bash "$hermitbox_vm_recipe" network)
(cd templates/vm-tools/root-network && bash "$hermitbox_vm_recipe" root-network)
rustup toolchain install
for hermitbox_vm_phase in bootstrap sources native-monitor bundle; do
  bash "$hermitbox_vm_recipe" "$hermitbox_vm_phase"
done
mkdir -p "$hermitbox_vm_destination"
cp "$RUNNER_TEMP/hermitbox-vm-linux-x64.tar.gz" "$RUNNER_TEMP/hermitbox-vm-sources.tar.gz" "$hermitbox_vm_destination/"
