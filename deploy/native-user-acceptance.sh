#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Run the one-command installer as a fresh ordinary account. Credentials stay in private
# logs and the installed CLI record; public observations contain no capability or API token.
set -eu
umask 077
test "$(id -u)" -ne 0
export PATH="$HOME/.local/bin:$PATH"
export HERMITBOX_RELEASE_BASE_URL=http://127.0.0.1:9876
cli="$HOME/.local/bin/hermitbox"
installer=
cleanup() {
  result=$?
  trap - EXIT HUP INT TERM
  if [ "$result" != 0 ]; then python3 deploy/local-diagnostics.py || true; fi
  if [ -x "$cli" ]; then "$cli" down --purge > "$HOME/native-cleanup.log" 2>&1 || true; fi
  if [ -n "$installer" ]; then kill "$installer" 2>/dev/null || true; fi
  exit "$result"
}
trap cleanup EXIT HUP INT TERM
(curl -fsS "$HERMITBOX_RELEASE_BASE_URL/install.sh" | sh) > "$HOME/install.log" 2>&1 &
installer=$!
deadline=$(($(date +%s) + 180))
until grep -q '"apiUrl"' "$HOME/install.log" && [ -x "$cli" ]; do
  # Without a user unit the installer returns once its background supervisor is ready.
  if ! kill -0 "$installer" 2>/dev/null && grep -q '"apiUrl"' "$HOME/install.log" && [ -x "$cli" ]; then break; fi
  if ! kill -0 "$installer" 2>/dev/null || [ "$(date +%s)" -ge "$deadline" ]; then
    echo 'Native user installation did not reach authenticated readiness; private account logs retained' >&2
    exit 1
  fi
  sleep 1
done
python3 - <<'PY'
import json, pathlib, stat
record = json.loads((pathlib.Path.home()/'.config/hermitbox/installation.json').read_text())
assert record['preset'] == 'user' and record['tier'] == 'process'
assert not record.get('engineSocket'), 'The ordinary tool fixture must have no engine'
descriptor = pathlib.Path(record['bundle'])/'bin/process-tools.json'
assert descriptor.is_file()
vm = pathlib.Path(record['bundle'])/'bin/vm-bundle.json'
assert vm.is_file() and not vm.is_symlink(), 'The signed host bundle must carry its VM pin'
assert stat.S_IMODE(vm.stat().st_mode) == 0o444, 'The VM descriptor must remain immutable'
print('installed_preset=user tier=process engine=none protected_descriptor=present vm_descriptor=readonly')
PY
readme_output=$("${HERMITBOX_NATIVE_ACCEPTANCE_BIN:?}" readme-quickstart)
if [ "$readme_output" != hello ]; then
  echo 'The first README SDK example must print hello' >&2
  exit 1
fi
echo 'readme_sdk_quickstart=hello'
# Install client dependencies only after the fresh-account product install succeeds. Pip's
# cache can inherit a group-writable runner umask; it must not pre-create managed ancestry.
if [ -n "${HERMITBOX_PYTHON:-}" ]; then
  python3 -m venv "$HOME/sdk-python"
  "$HERMITBOX_PYTHON" -m pip install --no-cache-dir "$HOME/sdk-source" > "$HOME/sdk-install.log" 2>&1
else
  python3 -m pip install --user --break-system-packages --no-cache-dir "$HOME/sdk-source" > "$HOME/sdk-install.log" 2>&1
fi
"${HERMITBOX_NATIVE_ACCEPTANCE_BIN:?}"
if [ "${HERMITBOX_NATIVE_VM:-off}" = on ]; then ./vm-acceptance; fi
cp "$HOME/.config/hermitbox/installation.json" "$HOME/before-purge.json"
if ! "$cli" down --purge > "$HOME/native-purge.log" 2>&1; then
  echo 'Native purge failed:' >&2
  tail -c 4000 "$HOME/native-purge.log" >&2
  exit 1
fi
for left in \
  "$HOME/.config/hermitbox" \
  "$HOME/.local/share/hermitbox" \
  "$HOME/.local/state/hermitbox" \
  "$HOME/.cache/hermitbox" \
  "$HOME/.cache/hermitbox-runtime" \
  "$HOME/.local/share/hermitbox-cli" \
  "$HOME/.local/bin/hermitbox" \
  "$HOME/.config/systemd/user/hermitbox.service" \
  "$HOME/.config/systemd/user/default.target.wants/hermitbox.service"; do
  if [ -e "$left" ]; then echo "Native purge left $left" >&2; exit 1; fi
done
if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -e "$XDG_RUNTIME_DIR/hermitbox" ]; then
  echo "Native purge left $XDG_RUNTIME_DIR/hermitbox" >&2
  exit 1
fi
python3 - "$HOME/before-purge.json" <<'PY'
import json, os, pathlib, socket, subprocess, sys
from urllib.parse import urlparse

record = json.loads(pathlib.Path(sys.argv[1]).read_text())
home = pathlib.Path.home()
uid = os.getuid()
parsed = urlparse(record['apiUrl'])
port = parsed.port or (443 if parsed.scheme == 'https' else 80)
try:
    with socket.create_connection((parsed.hostname or '127.0.0.1', port), timeout=1):
        raise SystemExit(f'Port {port} is still accepting connections after native purge')
except OSError:
    pass

ancestors = set()
pid = os.getpid()
while pid > 1 and pid not in ancestors:
    ancestors.add(pid)
    try:
        status = pathlib.Path(f'/proc/{pid}/status').read_text()
    except OSError:
        break
    pid = next((int(line.split()[1]) for line in status.splitlines() if line.startswith('PPid:')), 0)

names = {
    'hermitbox', 'hermitbox.real', 'hermitboxd', 'hermitboxd.real',
    'hermitbox-control', 'hermitbox-control.real', 'hermitbox-edge', 'hermitbox-edge.real',
    'hermitbox-image', 'hermitbox-image.real', 'hermitbox-agent', 'postgres', 'rustfs',
}
purged_roots = tuple(
    p for p in [record.get('bundle'), record.get('paths', {}).get('state'), record.get('paths', {}).get('runtime')]
    if p
)
leftovers = []
for entry in os.listdir('/proc'):
    if not entry.isdigit():
        continue
    proc_pid = int(entry)
    if proc_pid <= 1 or proc_pid in ancestors:
        continue
    try:
        if pathlib.Path(f'/proc/{entry}').stat().st_uid != uid:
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
assert not leftovers, f'Processes survived native purge: {leftovers}'

for profile in ('.profile', '.bashrc', '.bash_profile', '.zprofile', '.zshrc'):
    path = home / profile
    if path.is_file():
        text = path.read_text(errors='replace')
        assert '# >>> hermitbox user PATH >>>' not in text, f'PATH block remained in {path}'
        assert '# <<< hermitbox user PATH <<<' not in text, f'PATH block remained in {path}'

if record.get('userUnit'):
    env = dict(os.environ)
    env.setdefault('XDG_RUNTIME_DIR', f'/run/user/{uid}')
    active = subprocess.run(
        ['systemctl', '--user', '--no-ask-password', 'is-active', 'hermitbox.service'],
        env=env, capture_output=True, text=True,
    )
    assert active.returncode != 0, f'hermitbox.service still active after native purge: {active.stdout}'
    units = subprocess.run(
        ['systemctl', '--user', '--no-ask-password', 'list-unit-files', 'hermitbox.service', '--no-legend'],
        env=env, capture_output=True, text=True,
    )
    assert not units.stdout.strip(), f'hermitbox.service still loaded after native purge: {units.stdout}'
PY
rm -f "$HOME/before-purge.json"
echo 'native_installed_acceptance=passed purge=complete'
