#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Run inside a fresh ordinary account. Logs with the first key stay private and are never
# copied to CI output; failure diagnostics report only the last startup failure line.
set -eu
umask 077
export PATH="$HOME/.local/bin:$PATH"
export HERMITBOX_RELEASE_BASE_URL=http://127.0.0.1:9876
cli="$HOME/.local/bin/hermitbox"
config="$HOME/.config/hermitbox"
if [ "$(id -u)" = 0 ]; then cli=/usr/local/bin/hermitbox; config=/etc/hermitbox-local; fi
started=$(date +%s)
installer_pid=
upgrade_pid=
phase=bootstrap
cleanup() {
  result=$?
  if [ "$result" != 0 ]; then
    echo "Acceptance failed during $phase" >&2
    if command -v journalctl >/dev/null; then
      journalctl --user-unit hermitbox.service --no-pager -n 60 > "$HOME/unit.log" 2>&1 || true
    fi
    python3 /local-diagnostics.py
  fi
  if [ -x "$cli" ]; then "$cli" down --purge > "$HOME/cleanup.log" 2>&1 || true; fi
  if [ -n "$installer_pid" ]; then kill "$installer_pid" 2>/dev/null || true; fi
  if [ -n "$upgrade_pid" ]; then kill "$upgrade_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT HUP INT TERM
(curl -fsS "$HERMITBOX_RELEASE_BASE_URL/install.sh" | sh) > "$HOME/install.log" 2>&1 &
installer_pid=$!
ready() {
  log=$1
  parent=$2
  deadline=$(($(date +%s) + 180))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if grep -q '"apiUrl"' "$log" && [ -x "$cli" ]; then return; fi
    if ! kill -0 "$parent" 2>/dev/null; then
      # Without a user unit the installer returns once its background supervisor is ready.
      if grep -q '"apiUrl"' "$log" && [ -x "$cli" ]; then return; fi
      echo "The installer exited before authenticated readiness during $phase" >&2
      exit 1
    fi
    sleep 1
  done
  echo 'The installer did not reach authenticated readiness; private logs retained in the test account' >&2
  exit 1
}
ready "$HOME/install.log" "$installer_pid"
python3 - "$config/installation.json" <<'PY'
import json, os, pathlib, subprocess, sys
r = json.loads(pathlib.Path(sys.argv[1]).read_text())
print('user_unit='+str(r['userUnit'])+' enabled_linger='+str(r['enabledLinger']))
if os.environ.get('HERMITBOX_TEST_ENGINE_SOCKET'):
    import tomllib
    expected = os.environ['HERMITBOX_TEST_ENGINE_SOCKET']
    assert r['engineSocket'] == expected
    configurations = [tomllib.loads(path.read_text()) for path in pathlib.Path(r['paths']['config']).glob('*.toml')]
    assert any(value.get('docker', {}).get('socket') == expected for value in configurations)
    print('selected_engine=retained_in_service_configuration')
metadata = json.loads((pathlib.Path(r['bundle'])/'bundle.json').read_text())
# The installed server is the release deploy/postgresql.json pins; theseus-rs's X.Y.0 reports X.Y.
reported = subprocess.run([str(pathlib.Path(r['bundle'])/'postgres/bin/postgres'), '--version'],
                          capture_output=True, text=True, check=True).stdout.split()[-1]
assert reported == '.'.join(metadata['postgres']['version'].split('.')[:2]), (reported, metadata['postgres'])
print('embedded_postgres_version='+reported)
if os.getuid() == 0:
    # PostgreSQL 17 file layout: postmaster.pid's first line identifies the server.
    pid = int((pathlib.Path(r['paths']['state'])/'postgres/data/postmaster.pid').read_text().splitlines()[0])
    uid = pathlib.Path('/proc/'+str(pid)).stat().st_uid
    assert uid == metadata['serviceUid'] and uid != 0
    print('embedded_postgres_uid=nonzero')
PY
if [ "${HERMITBOX_EXPECT_WASM:-0}" = 1 ]; then
  python3 -c 'import json,pathlib; assert json.loads((pathlib.Path.home()/".config/hermitbox/installation.json").read_text())["tier"] == "wasm"'
fi
phase=hello
[ "$(hermitbox run -- echo hello)" = hello ]
[ "$(sh -lc 'hermitbox run -- echo hello')" = hello ]
echo "seconds_to_hello=$(($(date +%s)-started))"
if [ "${HERMITBOX_EXPECT_WASM:-0}" != 1 ]; then
  # Where the host delegates memory and cpu, a process sandbox past its memory.max is OOM-killed
  # inside its own cgroup and the rest survives, and its cpu.max throttles it; where it doesn't,
  # the CPU ceiling is refused naming cpu-limit. HERMITBOX_EXPECT_PROCESS_LIMITS=on requires the first.
  phase=process-limits
  printf '{"isolation":"process","resources":{"memoryMb":320,"cpuMillis":100}}\n' > "$HOME/limited.json"
  if hermitbox sandbox create --spec "$HOME/limited.json" > "$HOME/limited.out" 2>&1; then
    box=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["id"])' "$HOME/limited.out")
    python3 - "$box" <<'PY'
import json, subprocess, sys, time
deadline = time.monotonic() + 60
while True:
    view = json.loads(subprocess.run(['hermitbox', 'sandbox', 'get', sys.argv[1]], check=True, capture_output=True).stdout)
    if view['guarantees']['memory-limit'] and view['guarantees']['cpu-limit']:
        break
    assert time.monotonic() < deadline, view['guarantees']
    time.sleep(1)
PY
    # Its own cgroup: the one hermitbox-<key> with a CPU ceiling (control sizes it in whole units).
    cgroup=$(python3 -c '
import os
read = lambda root, name: open(os.path.join(root, name)).read().split()
found = [root for root, _, files in os.walk("/sys/fs/cgroup") if os.path.basename(root).startswith("hermitbox-")
         and "cpu.max" in files and read(root, "cpu.max")[0] != "max"]
assert len(found) == 1, found
assert read(found[0], "memory.max")[0] != "max", read(found[0], "memory.max")
print(found[0])')
    quota=$(python3 -c 'import sys; q, p = open(sys.argv[1] + "/cpu.max").read().split(); print(int(q) / int(p))' "$cgroup")
    counter() { sed -n "s/^$2 //p" "$cgroup/$1"; }
    throttled=$(counter cpu.stat nr_throttled)
    share=$(hermitbox sandbox exec "$box" -- python3 -c 'import time
cpu, wall = time.process_time(), time.monotonic()
while time.monotonic() - wall < 3: pass
print(round((time.process_time() - cpu) / (time.monotonic() - wall), 3))')
    # Throttled to its ceiling, with room for the period's edges, and well short of a whole CPU.
    python3 -c 'import sys; share, quota = map(float, sys.argv[1:]); assert share < min(quota * 1.5, 0.9), (share, quota)' "$share" "$quota"
    [ "$(counter cpu.stat nr_throttled)" -gt "$throttled" ]
    # The kernel can kill the supervisor too. Measure CPU while the sandbox is live, then
    # verify OOM in its own leaf and exercise the installation again after deletion.
    oom=$(python3 "$(dirname "$0")/process_oom.py" "$cgroup" "$config/node.log" "$HOME/oom.out" \
      hermitbox sandbox exec "$box" -- python3 -c 'b = b"x" * (1024 << 20)')
    hermitbox sandbox rm "$box" > "$HOME/limited-deleted.json"
    [ "$(hermitbox run -- echo hello)" = hello ]
    echo "process_limits=on $oom cpu_max=$quota cpu_share=$share host=survived"
  else
    grep -q 'cpu-limit' "$HOME/limited.out"
    if [ "${HERMITBOX_EXPECT_PROCESS_LIMITS:-}" = on ]; then
      echo 'Process limits were expected on this host' >&2
      tail -n 5 "$HOME/limited.out" >&2
      exit 1
    fi
    echo 'process_limits=off cpu_ceiling=refused'
  fi
fi
if [ "${HERMITBOX_EXPECT_BOTH_TIERS:-0}" = 1 ]; then
  phase=both-tiers
  [ "$(hermitbox run --isolation process -- echo hello)" = hello ]
  [ "$(hermitbox run --isolation container --image alpine:3.22 -- echo hello)" = hello ]
  echo 'process=hello container=hello'
fi
if [ "${HERMITBOX_EXPECT_CONTAINER:-}" = on ]; then
  phase=explicit-container
  box=$(hermitbox sandbox create --isolation container --image alpine:3.22 | python3 -c 'import json,sys;r=json.load(sys.stdin);assert r["isolation"] == "container";assert r["guarantees"]["private-pids"];assert not r["guarantees"]["memory-limit"];assert not r["guarantees"]["cpu-limit"];assert not r["guarantees"]["memory-sleep"];print(r["id"])')
  [ "$(hermitbox run --isolation container --image alpine:3.22 -- echo hello)" = hello ]
  hermitbox sandbox rm "$box" > "$HOME/deleted-image.json"
  [ "$(hermitbox run --isolation process --network none -- echo private-process)" = private-process ]
  echo 'rootless_container=running explicit_limits=off process_network_none=running'
elif [ "${HERMITBOX_EXPECT_CONTAINER:-}" = off ]; then
  phase=explicit-container-refusal
  if hermitbox sandbox create --isolation container --image alpine:3.22 > "$HOME/refused-image.log" 2>&1; then
    echo 'Unsupported container mapping created a sandbox' >&2
    exit 1
  fi
  grep -Eiq 'container|isolation' "$HOME/refused-image.log"
  [ "$(hermitbox run --isolation process -- echo hello)" = hello ]
  [ "$(hermitbox run --isolation process --network none -- echo private-process)" = private-process ]
  echo 'rootless_container=refused process=running process_network_none=running'
fi
# Check never generates credentials, rewrites configuration or starts another supervisor.
find "$config" -type f ! -name '*.log' -exec sha256sum {} \; | sort > "$HOME/before-check"
hermitbox up --check > "$HOME/check.json"
find "$config" -type f ! -name '*.log' -exec sha256sum {} \; | sort > "$HOME/after-check"
python3 -c 'import filecmp,sys; assert filecmp.cmp(sys.argv[1],sys.argv[2],shallow=False)' "$HOME/before-check" "$HOME/after-check"
hermitbox up > "$HOME/repeated.log"
if grep -q '"apiKey"' "$HOME/repeated.log"; then echo 'Repeated the first key' >&2; exit 1; fi
phase=retained-workload
key_before=$(hermitbox config key | sha256sum)
if [ "${HERMITBOX_EXPECT_CONTAINER:-}" = on ]; then
  box=$(hermitbox sandbox create --isolation container --image alpine:3.22 --idle 5m | python3 -c 'import json,sys;r=json.load(sys.stdin);assert r["isolation"] == "container";assert r["guarantees"]["private-pids"];print(r["id"])')
else
  box=$(hermitbox sandbox create --idle 5m | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
fi
printf 'state survives upgrade\n' > "$HOME/kept"
hermitbox sandbox cp "$HOME/kept" "$box:kept"
phase=upgrade
hermitbox upgrade > "$HOME/upgrade.log" 2>&1 &
upgrade_pid=$!
ready "$HOME/upgrade.log" "$upgrade_pid"
python3 - "$config/postgres.log" <<'PYLOG'
import pathlib, sys
if 'database "hermitbox" already exists' in pathlib.Path(sys.argv[1]).read_text():
    raise SystemExit('Embedded PostgreSQL tried to create its existing database during upgrade')
PYLOG
[ "$(hermitbox config key | sha256sum)" = "$key_before" ]
if grep -q '"apiKey"' "$HOME/upgrade.log"; then echo 'Upgrade repeated the first key' >&2; exit 1; fi
phase=restore
hermitbox sandbox start "$box" > "$HOME/restarted-box.json"
hermitbox sandbox cp "$box:kept" "$HOME/restored"
python3 -c 'import filecmp,sys; assert filecmp.cmp(sys.argv[1],sys.argv[2],shallow=False)' "$HOME/kept" "$HOME/restored"
[ "$(hermitbox run -- echo hello)" = hello ]
if [ "${HERMITBOX_EXPECT_CONTAINER:-}" = on ]; then
  phase=engine-outage
  python3 "${HERMITBOX_ENGINE_OUTAGE_PROBE:?}" "$cli" "$box"
  hermitbox sandbox cp "$box:kept" "$HOME/after-engine-outage"
  python3 -c 'import filecmp,sys; assert filecmp.cmp(sys.argv[1],sys.argv[2],shallow=False)' "$HOME/kept" "$HOME/after-engine-outage"
fi
# Leave the real retained workload for purge to stop, rather than deleting it through the API.
phase=purge
python3 - "$config/installation.json" "$HOME/before-purge.json" <<'PY'
import json, pathlib, sys
record = json.loads(pathlib.Path(sys.argv[1]).read_text())
meta = pathlib.Path(record['bundle']) / 'bundle.json'
if meta.is_file():
    record['serviceUid'] = json.loads(meta.read_text()).get('serviceUid')
pathlib.Path(sys.argv[2]).write_text(json.dumps(record))
PY
hermitbox down --purge > "$HOME/purged.json"
if [ "$(id -u)" = 0 ]; then
  for path in /etc/hermitbox-local /var/lib/hermitbox /opt/hermitbox/local /opt/hermitbox/cache /run/hermitbox-local /opt/hermitbox/cli /usr/local/bin/hermitbox /opt/hermitbox/operation.sqlite; do test ! -e "$path"; done
  test ! -e "$HOME/.config/hermitbox/client.json"
else
  for path in .config/hermitbox .local/share/hermitbox .local/state/hermitbox .cache/hermitbox .cache/hermitbox-runtime .local/share/hermitbox-cli .local/bin/hermitbox .hermitbox-operation.sqlite .config/systemd/user/hermitbox.service .config/systemd/user/default.target.wants/hermitbox.service; do test ! -e "$HOME/$path"; done
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then test ! -e "$XDG_RUNTIME_DIR/hermitbox"; fi
fi
python3 - "$HOME/before-purge.json" <<'PY'
import http.client, json, os, pathlib, socket, subprocess, sys
from urllib.parse import urlparse

record = json.loads(pathlib.Path(sys.argv[1]).read_text())
home = pathlib.Path.home()
uid = os.getuid()
service_uid = record.get('serviceUid')

# Nothing may remain listening on the purged installation's API port.
parsed = urlparse(record['apiUrl'])
port = parsed.port or (443 if parsed.scheme == 'https' else 80)
try:
    with socket.create_connection((parsed.hostname or '127.0.0.1', port), timeout=1):
        raise SystemExit(f'Port {port} is still accepting connections after purge')
except OSError:
    pass

# Collect our own ancestor chain so the test harness itself is never flagged.
ancestors = set()
pid = os.getpid()
while pid > 1 and pid not in ancestors:
    ancestors.add(pid)
    try:
        status = pathlib.Path(f'/proc/{pid}/status').read_text()
    except OSError:
        break
    ppid = next((int(line.split()[1]) for line in status.splitlines() if line.startswith('PPid:')), 0)
    pid = ppid

names = {
    'hermitbox', 'hermitbox.real', 'hermitboxd', 'hermitboxd.real',
    'hermitbox-control', 'hermitbox-control.real', 'hermitbox-edge', 'hermitbox-edge.real',
    'hermitbox-image', 'hermitbox-image.real', 'hermitbox-agent', 'postgres', 'rustfs',
}
purged_roots = tuple(
    p for p in [record.get('bundle'), record.get('paths', {}).get('state'), record.get('paths', {}).get('runtime')]
    if p
)
uids = {uid} | ({service_uid} if uid == 0 and isinstance(service_uid, int) else set())
leftovers = []
for entry in os.listdir('/proc'):
    if not entry.isdigit():
        continue
    proc_pid = int(entry)
    if proc_pid <= 1 or proc_pid in ancestors:
        continue
    try:
        proc_uid = pathlib.Path(f'/proc/{entry}').stat().st_uid
        if proc_uid not in uids:
            continue
        argv = [a for a in pathlib.Path(f'/proc/{entry}/cmdline').read_bytes().decode('utf-8', 'replace').split('\0') if a]
        cgroup = pathlib.Path(f'/proc/{entry}/cgroup').read_text()
    except OSError:
        continue
    if not argv:
        continue
    exe = os.path.basename(argv[0])
    joined = ' '.join(argv)
    if (
        exe in names
        or any(root in arg for root in purged_roots for arg in argv)
        or (exe in {'tini', 'flock'} and 'hermitbox' in joined)
        or 'hermitbox-' in cgroup
    ):
        leftovers.append((proc_pid, argv[:4]))
assert not leftovers, f'Processes survived purge: {leftovers}'

# No PATH block may remain in POSIX shell startup files.
for profile in ('.profile', '.bashrc', '.bash_profile', '.zprofile', '.zshrc'):
    path = home / profile
    if path.is_file():
        text = path.read_text(errors='replace')
        assert '# >>> hermitbox user PATH >>>' not in text, f'PATH block remained in {path}'
        assert '# <<< hermitbox user PATH <<<' not in text, f'PATH block remained in {path}'

# When a systemd user unit managed the installation, reload must leave it absent and inactive.
if uid != 0 and record.get('userUnit'):
    env = dict(os.environ)
    env.setdefault('XDG_RUNTIME_DIR', f'/run/user/{uid}')
    active = subprocess.run(
        ['systemctl', '--user', '--no-ask-password', 'is-active', 'hermitbox.service'],
        env=env, capture_output=True, text=True,
    )
    assert active.returncode != 0, f'hermitbox.service still active after purge: {active.stdout}'
    units = subprocess.run(
        ['systemctl', '--user', '--no-ask-password', 'list-unit-files', 'hermitbox.service', '--no-legend'],
        env=env, capture_output=True, text=True,
    )
    assert not units.stdout.strip(), f'hermitbox.service still loaded after purge: {units.stdout}'

# When a container engine was attached, no Hermitbox-managed container may survive purge.
engine_socket = record.get('engineSocket') or ''
if engine_socket and os.path.exists(engine_socket):
    class UnixHTTP(http.client.HTTPConnection):
        def connect(self):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(5)
            s.connect(engine_socket)
            self.sock = s
    conn = UnixHTTP('localhost')
    conn.request('GET', '/containers/json?all=1')
    resp = conn.getresponse()
    assert resp.status == 200, f'Engine query failed: {resp.status}'
    containers = json.loads(resp.read().decode())
    remaining = [
        c.get('Names') or [c.get('Id', '')[:12]]
        for c in containers
        if any(k.startswith(('blocklyd.', 'hermitbox.')) for k in (c.get('Labels') or {}))
    ]
    assert not remaining, f'Managed containers survived purge: {remaining}'
PY
rm -f "$HOME/before-purge.json"
echo 'upgrade_state=preserved purge=complete'
