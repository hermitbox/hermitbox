#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# The installed server preset's hermitboxd, as its own unit (deploy/hermitboxd.service) runs it, proved
# kernel network policy for process sandboxes at its current start: every program loaded,
# attached to a cgroup below the unit's, a process moved in, and all of it removed again. Read
# from that process's own journal line. The preset's control plane requires private-network,
# private-pids, memory-limit and cpu-limit of every sandbox; the process tier gives the limits
# and private-pids here but not private-network, so no process sandbox is placed through it
# here; CI runs the policy suite under the unit's settings ("Kernel network policy under the
# installed root unit"). Changes nothing.
set -eu
pid=$(systemctl show hermitboxd --property=MainPID --value)
test "$pid" -gt 0
line=$(sudo journalctl "_PID=$pid" _SYSTEMD_UNIT=hermitboxd.service --no-pager --output=cat | grep 'kernel network policy' | tail -n 1)
echo "$line"
case $line in
  *'"on":true'* | *'on=true'*) echo 'root_installed_kernel_network_policy=on' ;;
  *) echo 'The installed hermitboxd did not prove kernel network policy' >&2; exit 1 ;;
esac

# The process tier reports private PIDs only after its supervisor starts through the
# namespace helper as a sandbox user. Read the installed node's own heartbeat after this
# service start. A privileged doctor outside the unit sees different kernel restrictions.
node=$(sudo jq -er '.nodeId' /var/lib/hermitboxd/identity/node.json)
# Seconds since the epoch: Postgres can't read systemd's default form, which leads with the weekday.
started=$(systemctl show hermitboxd --property=ActiveEnterTimestamp --value --timestamp=unix)
started=${started#@}
private_pids=$(sudo docker exec -i hermitbox-postgres psql -XAt -v ON_ERROR_STOP=1 \
  -U hermitbox -d hermitbox -v node="$node" -v started="$started" <<'SQL'
SELECT features ? 'tier-process:private-pids'
FROM fleet_nodes
WHERE id = :'node' AND last_heartbeat_at >= to_timestamp(:'started'::double precision);
SQL
)
if [ "$private_pids" != t ]; then
  echo 'The installed server did not advertise private PIDs for process sandboxes' >&2
  # Why, in the unit's own words: its probe's reason, and whether up loaded the helper's profile.
  sudo journalctl "_PID=$pid" _SYSTEMD_UNIT=hermitboxd.service --no-pager --output=cat \
    | grep 'without namespaces' | tail -n 3 >&2 || true
  echo "apparmor_restrict_unprivileged_userns=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo absent)" >&2
  sudo grep -s hermitbox-namespaces /sys/kernel/security/apparmor/profiles >&2 || echo 'hermitbox-namespaces is not loaded' >&2
  exit 1
fi
echo 'root_installed_process_private_pids=on'
