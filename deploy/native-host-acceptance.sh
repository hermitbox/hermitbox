#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Prepare a disposable hosted runner, then run every installer/tool call as a fresh ordinary
# account without engine access. No production install acquires root or changes host trust.
# HERMITBOX_NATIVE_CHECKS and HERMITBOX_NATIVE_SAMPLES choose this runner's share of the tool
# checks and timing cohorts (deploy/native-samples.ts); HERMITBOX_NATIVE_HOST_INSTALL=off only
# prepares the fixture that deploy/native-container-acceptance.sh reads.
set -euo pipefail
hermitbox_native_artifacts="$RUNNER_TEMP/native-distribution"
hermitbox_native_trust="$RUNNER_TEMP/native-host-trust"
if [ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
fi
. deploy/loopback-tls.sh
hermitbox_native_tls=
hermitbox_native_http=
hermitbox_vm_memory=
hermitbox_vm_socket=
hermitbox_vm_public=
hermitbox_vm_address="$PWD/deploy/vm-host-public-address.sh"
if [ "${HERMITBOX_NATIVE_HOST_INSTALL:-on}" = off ]; then
  hermitbox_loopback_tls_certs "$hermitbox_native_trust"
  : > "$RUNNER_TEMP/native-host-artifact-server.log"
  : > "$RUNNER_TEMP/native-host-release-server.log"
else
  hermitbox_loopback_tls "$hermitbox_native_artifacts" "$hermitbox_native_trust" "$RUNNER_TEMP/native-host-artifact-server.log"
  hermitbox_native_tls=$hermitbox_loopback_tls_pid
  python3 -m http.server 9876 --bind 127.0.0.1 --directory "$PWD/host-artifacts" > "$RUNNER_TEMP/native-host-release-server.log" 2>&1 &
  hermitbox_native_http=$!
fi
copy_vm_baseline() {
  local name=$1 source="/home/hermitboxtools/$1" output="$RUNNER_TEMP/$1"
  if ! sudo -u hermitboxtools test -e "$source"; then return 0; fi
  if sudo -u hermitboxtools python3 - "$source" > "$output.pending" <<'PY'
import os
import stat
import sys

limit = 16 * 1024 * 1024
with os.fdopen(os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as report:
    info = os.fstat(report.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_size > limit:
        raise SystemExit('Invalid VM baseline report')
    data = report.read(limit + 1)
    if len(data) > limit:
        raise SystemExit('VM baseline report exceeds its bound')
    sys.stdout.buffer.write(data)
PY
  then
    mv -- "$output.pending" "$output"
  else
    rm -f -- "$output.pending"
    echo "Could not retain $name" >&2
    return 1
  fi
}
cleanup() {
  result=$?
  trap - EXIT
  if [ -n "$hermitbox_vm_public" ]; then bash "$hermitbox_vm_address" down || result=1; fi
  if sudo test -f /home/hermitboxtools/native-process-measurements.json; then
    sudo cp /home/hermitboxtools/native-process-measurements.json "$RUNNER_TEMP/native-process-measurements.json" || result=1
    sudo chown "$(id -u):$(id -g)" "$RUNNER_TEMP/native-process-measurements.json" || result=1
  fi
  if sudo test -f /home/hermitboxtools/vm-installed-measurements.json; then
    sudo cp /home/hermitboxtools/vm-installed-measurements.json "$RUNNER_TEMP/vm-installed-measurements.json" || result=1
    sudo chown "$(id -u):$(id -g)" "$RUNNER_TEMP/vm-installed-measurements.json" || result=1
  fi
  if [ "${HERMITBOX_MEASURE_VM:-off}" = on ]; then
    for suffix in json md; do
      copy_vm_baseline "hermitbox-vm-baseline.$suffix" || result=1
    done
  fi
  if [ -n "$hermitbox_vm_memory" ]; then
    sudo kill "$hermitbox_vm_memory" 2>/dev/null || true
    wait "$hermitbox_vm_memory" || true
  fi
  if sudo test -f /home/hermitboxtools/sdk-install.log; then
    sudo cp /home/hermitboxtools/sdk-install.log "$RUNNER_TEMP/native-python-sdk-install.log" || result=1
    sudo chown "$(id -u):$(id -g)" "$RUNNER_TEMP/native-python-sdk-install.log" || result=1
  fi
  for pid in $hermitbox_native_tls $hermitbox_native_http; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  done
  exit "$result"
}
trap cleanup EXIT
if [ "${HERMITBOX_NATIVE_HOST_INSTALL:-on}" != off ]; then
  curl --retry 5 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:9876/install.sh > /dev/null
  curl --retry 5 --retry-connrefused --retry-delay 1 --head -fsS https://127.0.0.1:9877/hermitbox-process-tools-linux-x64.tar.gz > /dev/null
  sudo useradd --create-home --shell /bin/bash hermitboxtools
fi
if [ "${HERMITBOX_NATIVE_VM:-off}" = on ]; then
  sudo modprobe kvm
  test -c /dev/kvm
  sudo chown hermitboxtools:hermitboxtools /dev/kvm
  hermitbox_vm_public=$(bash "$hermitbox_vm_address" up)
fi
hermitbox_native_fixture=$(mktemp -d /tmp/hermitbox-native-acceptance.XXXXXX)
chmod 755 "$hermitbox_native_fixture"
mkdir -p "$hermitbox_native_fixture/deploy" "$hermitbox_native_fixture/templates/process-tools" \
  "$hermitbox_native_fixture/sdk/typescript/test/fixtures" "$hermitbox_native_fixture/sdk" \
  "$hermitbox_native_fixture/agent/tests/fixtures"
cp deploy/native-user-acceptance.sh deploy/native-container-acceptance.sh \
  deploy/local-diagnostics.py deploy/tool-artifact-server.py "$hermitbox_native_fixture/deploy/"
cp templates/process-tools/artifacts.json "$hermitbox_native_fixture/templates/process-tools/"
cp sdk/typescript/test/fixtures/chart.cjs "$hermitbox_native_fixture/sdk/typescript/test/fixtures/"
cp -a sdk/python "$hermitbox_native_fixture/sdk/python"
cp agent/tests/fixtures/desktop-application.html "$hermitbox_native_fixture/agent/tests/fixtures/"
# Resolve the verbatim example against this checkout's SDK, just as a consumer's package would.
(
  example=$(mktemp sdk/typescript/readme-example.XXXXXX.ts)
  trap 'rm -f "$example"' EXIT
  bun control/tools/readme-example.ts --print-first README.md ts > "$example"
  bun build "$example" --target=bun --outfile "$hermitbox_native_fixture/readme-quickstart.mjs"
)
find "$hermitbox_native_fixture" -type d -exec chmod 755 {} +
find "$hermitbox_native_fixture" -type f -exec chmod 644 {} +
bun build --compile deploy/native-tools-acceptance.ts --outfile "$hermitbox_native_fixture/acceptance"
chmod 755 "$hermitbox_native_fixture/acceptance"
if [ "${HERMITBOX_NATIVE_VM:-off}" = on ]; then
  bun build --compile deploy/vm-installed-acceptance.ts --outfile "$hermitbox_native_fixture/vm-acceptance"
  chmod 755 "$hermitbox_native_fixture/vm-acceptance"
  install -m 0755 "$RUNNER_TEMP/vm-installed-preview/vm-http" "$hermitbox_native_fixture/vm-http"
fi
if [ "${HERMITBOX_NATIVE_VM:-off}" = on ]; then
  hermitbox_vm_socket="$hermitbox_native_fixture/vm-memory.sock"
  exec {hermitbox_vm_log}>"$RUNNER_TEMP/vm-memory-fixture.log"
  sudo python3 deploy/vm-memory-fixture.py --uid "$(id -u hermitboxtools)" --socket "$hermitbox_vm_socket" \
    --sampler "$PWD/control/tools/tier-memory.py" >&"$hermitbox_vm_log" 2>&1 &
  hermitbox_vm_memory=$!
  exec {hermitbox_vm_log}>&-
  hermitbox_vm_deadline=$(($(date +%s) + 30))
  until [ -S "$hermitbox_vm_socket" ]; do
    if [ "$(date +%s)" -ge "$hermitbox_vm_deadline" ]; then exit 1; fi
    sleep 1
  done
fi
printf '%s\n' "$hermitbox_native_fixture" > "$RUNNER_TEMP/native-fixture-path"
if [ "${HERMITBOX_NATIVE_HOST_INSTALL:-on}" = off ]; then exit 0; fi
hermitbox_native_share=(HERMITBOX_NATIVE_CHECKS="${HERMITBOX_NATIVE_CHECKS:-on}")
if [ -n "${HERMITBOX_NATIVE_SAMPLES+set}" ]; then
  hermitbox_native_share+=(HERMITBOX_NATIVE_SAMPLES="$HERMITBOX_NATIVE_SAMPLES")
fi
if [ -n "${HERMITBOX_NATIVE_SAMPLE_COUNT+set}" ]; then
  hermitbox_native_share+=(HERMITBOX_NATIVE_SAMPLE_COUNT="$HERMITBOX_NATIVE_SAMPLE_COUNT")
fi
if [ -n "${HERMITBOX_BENCH_REPETITIONS+set}" ]; then
  hermitbox_native_share+=(HERMITBOX_BENCH_REPETITIONS="$HERMITBOX_BENCH_REPETITIONS")
fi
sudo cp -a sdk/python /home/hermitboxtools/sdk-source
sudo chown -R hermitboxtools:hermitboxtools /home/hermitboxtools/sdk-source
cd "$hermitbox_native_fixture"
sudo -u hermitboxtools -H env -i HOME=/home/hermitboxtools PATH=/usr/local/bin:/usr/bin:/bin \
  HERMITBOX_NATIVE_ACCEPTANCE_BIN="$hermitbox_native_fixture/acceptance" HERMITBOX_PYTHON=/home/hermitboxtools/sdk-python/bin/python \
  HERMITBOX_VM_MEMORY_SOCKET="$hermitbox_vm_socket" HERMITBOX_VM_MEASUREMENTS=/home/hermitboxtools/vm-installed-measurements.json \
  HERMITBOX_MEASURE_VM="${HERMITBOX_MEASURE_VM:-off}" \
  HERMITBOX_VM_SOURCE="${HERMITBOX_VM_SOURCE:-}" HERMITBOX_VM_CI_URL="${HERMITBOX_VM_CI_URL:-}" HERMITBOX_VM_HOST_PUBLIC_ADDRESS="$hermitbox_vm_public" \
  HERMITBOX_NATIVE_BROWSER=on HERMITBOX_NATIVE_VM="${HERMITBOX_NATIVE_VM:-off}" HERMITBOX_NATIVE_MEASUREMENTS=/home/hermitboxtools/native-process-measurements.json \
  "${hermitbox_native_share[@]}" \
  /bin/sh deploy/native-user-acceptance.sh | tee "$RUNNER_TEMP/native-user-acceptance.log"
