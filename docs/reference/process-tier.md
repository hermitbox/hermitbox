<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Process isolation

The process tier runs each sandbox as confined Linux processes, with no host privilege. This page
is for operators and reviewers: it says exactly what confines a process sandbox, what the host
decides, and where the tier is weaker than a container. The host, never a request, chooses the
tier's mode and whether the kernel enforces its limits.

The release image runs the process tier when no usable Docker socket is present. The tier has
[two modes](#two-modes):

- where the host lets the sandbox's user create user namespaces, each sandbox starts in
  namespaces of its own;
- elsewhere, as in a default `docker run`, it creates no user, mount, PID or network namespace.

Separately, where the host delegates cgroup v2 controllers to `hermitboxd`, each sandbox gets a
cgroup of its own whose limits the kernel enforces ([Limits](#limits)). Where it doesn't, as in a
default `docker run`, Hermitbox writes no cgroup.

## Limits

Where `hermitboxd`'s cgroup can give its children the `memory` and `cpu` controllers (and `pids`),
each process sandbox runs in a cgroup of its own below it, `hermitbox-<key>`. Its network policy's
programs attach to that cgroup as well ([bpf.md](bpf.md)). Before its supervisor joins it,
`hermitboxd` writes and reads back:

| File | From | Means |
| --- | --- | --- |
| `memory.max`, `memory.swap.max` 0 | `resources.memoryMb` | The kernel's hard limit, with no swap beyond it, as a container's. Past it the kernel reclaims, then OOM-kills inside the sandbox's cgroup only |
| `cpu.max` | `resources.cpuMillis`, when asked | A ceiling: that many thousandths of a CPU per 100 ms period |
| `pids.max` | `resources.pidsLimit` or the node's default | Processes and threads in the sandbox, whatever their user |

A sandbox runs with exactly these or not at all, and can't change them: its filesystem policy
grants no part of `/sys/fs/cgroup`, even where it shares `hermitboxd`'s user.

The tier then announces `memory-limit` and `cpu-limit`, and each sandbox reports what it started
with. One started before its host delegated the controllers reports them off until it starts
again. There, the agent's sampled resident budget is set past reach: summing resident pages counts
shared ones more than once, and would kill a sandbox the kernel lets run.

Stats come from the cgroup: memory charged, CPU time, throttled periods and process count.
`resources.cpuWeight` stays a container's: it is refused on this tier.

Where the controllers are delegated:

| `hermitboxd` runs | Its cgroup |
| --- | --- |
| As the server preset's unit, as root | The unit's own (`Delegate=yes`): memory, cpu and pids |
| As the user preset's unit, an ordinary user | The user service's own (`Delegate=yes`), with what systemd gives users: memory and pids, and cpu from systemd 252 |
| In a default `docker run`, or from a shell | None: off, with the reason |

cgroup v2 lets a cgroup give its children controllers only while it holds no process of its own.
So Hermitbox's processes live in the `hermitbox-daemon` leaf of that cgroup, and both units name it
(`DelegateSubgroup=hermitbox-daemon`, systemd 254 and later). Before that, `hermitboxd` moves
itself there when it is its cgroup's only process, and never moves another.

Where none of this holds, `process-limits` in `hermitbox doctor` and the node's host document is
off, with what is missing and what turns it on. The tier announces neither guarantee, memory stays
the sampled budget below, and a request naming `resources.cpuMillis` is refused naming
`cpu-limit`.

Control places a CPU ceiling only on a tier announcing `cpu-limit`, and a deployment requiring
`memory-limit` only on one announcing it.

## Two modes

| | Plain | Namespaced |
| --- | --- | --- |
| When | The probe could not start the installation's helper in user namespaces | `process-namespaces` is on in `hermitbox doctor` |
| PIDs | One host PID view; Landlock keeps other sandboxes' `/proc` unreadable | PID 1 of its own PID namespace; other sandboxes' processes don't exist there (`private-pids`) |
| `/tmp` | Not granted; `TMPDIR` is the data directory's `.tmp` | A private `/tmp` of its own, granted to it alone, holding at most the node's `/tmp` size (`tmp_size_mb`) and never more than the sandbox's memory |
| The host's tree | All of it, under Landlock | Only what Landlock reads from (`/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`) and `/sys`; every other top-level directory, `/run`, `/var` and `/home` among them, is an empty tmpfs, with the sandbox's own directories bound back ([Unix sockets](#unix-sockets)) |
| IPC | The host's | Its own IPC namespace |
| `network: none` | A seccomp and Landlock filter in the shared network | Also an empty network namespace of its own (`private-network`) |
| Landlock, seccomp, limits | As below | The same, installed inside the namespaces |

The namespaced mode runs the installation's unmodified bubblewrap 0.13.1 (`namespaces/bin/bwrap`
beside the agent, LGPL-2.1-or-later, never setuid). It runs it as
`--unshare-user --unshare-pid --unshare-ipc --as-pid-1 --cap-drop ALL`. It binds the host's tree,
makes `/proc`, `/dev` and `/tmp` new, and puts an empty tmpfs over each top-level directory the
sandbox's policy reads nothing from. It then binds back read-only the directory holding
`/etc/resolv.conf`'s target where that lies under one, so name lookups follow the host's resolver,
and binds the sandbox's data, its agent and its tool directory. `network: none` adds
`--unshare-net`, and the node binds the supervisor's listeners in the host's network and passes
them in.

The probe is that same launch, run once per agent executable. A namespaced launch whose helper
fails is refused, never started plain. Each sandbox reports what it started with: `private-pids`
in the namespaced mode, and `private-network` only there, with network none. A request requiring
`private-pids` is placed only on nodes that announce it for the tier. A process request with
network none that requires `private-network`, as a server's default does, is placed on those same
nodes.

On Ubuntu 24.04 and later, only binaries an AppArmor profile names can use user namespaces.
`hermitbox doctor` then prints the one profile root installs for this installation's helper, and
the `apparmor_parser -r` that loads it. The `user` preset never installs it.

The `server` preset does. `hermitbox up` unpacks the release's helper
(`hermitbox-namespaces.tar.gz`) beside the agent in `/usr/local/lib/hermitbox`. Where the rule is
on, it writes the profile `hermitboxd` names for exactly that helper (`hermitboxd namespace-profile`)
to `/etc/apparmor.d/hermitbox-namespaces` and loads it. Where the rule is off, it removes one it
wrote. No sysctl changes.

The preset's unit lets `hermitboxd` create the helper's namespaces, and leaves its `/proc` without
the mounts the kernel refuses a new `/proc` under ([bpf.md](bpf.md)). Run again on a server already
enrolled, `hermitbox up` has the installed `hermitboxd` write its units as the release ships them
(`hermitboxd install-units`, the writer `hermitboxd join` uses). It then reloads systemd, and
restarts `hermitboxd` when one changed.

## Isolation

The API reports `isolation: process`; placement refuses a `container` request on this tier.
An image request returns 422 `invalid_request`, field `image`, problem
`this host runs the process tier; images are not available`.

### Users and data

Each sandbox has an agent supervisor and a persistent data directory. The default image runs
as container root and allocates separate UIDs/GIDs from the node's configured pool. A fresh
image started with `--user` uses one shared UID, and explicitly announces that weaker mode.

Public views also report `guarantees["separate-users"]`; creation can require it, and
placement refuses a shared-UID node. The host's credential-drop probe must succeed before
the uid-pool guarantee is announced. `hermitboxd doctor` checks Landlock and uses the same state
owner as `serve`, without requiring a container engine. See [host capabilities](host-capabilities.md).

Keep a persistent volume with the same owner when restarting. Changing the container user
does not grant access to a previous user's credentials.

### Userland

The userland is versioned with Hermitbox: Debian 13, Node 24, Python 3, sh, coreutils, git, curl,
and build-essential. Reviewed build-image digests are in Dockerfile; package versions come
from that Debian release's maintained repositories. Templates snapshot prepared data, not
arbitrary images. Commands start in their data directory. HOME and TMPDIR point there;
absolute `/data` and `/tmp` paths are not remapped into a private namespace.

### Filesystem

Landlock ABI 3 or later (Linux 6.2 or later with Landlock enabled) is required. Hermitbox refuses
to start sandbox compute if filesystem policy cannot be fully installed. System userland is
read-only, sandbox data is read-write, and other sandbox data and control credentials are
inaccessible. PTY device access and only the agent's own proc task directory are granted.
Everything else is refused, `/` itself included: `ls /` in a process sandbox fails with
"Permission denied", while `ls`, `ls /usr` and `ls "$HOME"` work.

The public `/etc/mime.types` file is readable for Python HTTP and MIME lookup. This grants no
read access to the rest of `/etc`; private service credentials remain outside the sandbox rules.

The memory sampler is a dedicated trusted thread created before filesystem restriction;
it never executes requests. Untrusted commands inherit the restriction.

### Unix sockets

Landlock before ABI 9 doesn't govern `connect(2)` to a pathname Unix socket. Without more, a
process sandbox could use any socket its user can open: on an ordinary user's install, that
user's session bus and service manager under `/run/user/<uid>`, and Docker's socket when the user
is in the `docker` group. What a host gives, from strongest:

| Isolation | Where | A sandbox can connect to |
| --- | --- | --- |
| `scoped` | The kernel has Landlock ABI 9 | Only sockets below its own data, tool and private `/tmp` directories. Landlock refuses every other one, whatever the socket file's owner and mode allow |
| `masked` | Below ABI 9, in the namespaced mode | Its own sockets, and any below `/usr`, `/etc` and the other directories its policy reads. The host's `/run`, `/var` and home directories aren't in its mount namespace |
| `none` | Below ABI 9, in the plain mode | Every socket its user can open |

The node announces the one it gives as the feature `process-unix-sockets-scoped`,
`process-unix-sockets-masked` or `process-unix-sockets-none`. `hermitbox doctor` shows it as
`process-unix-sockets`, with why and what turns on more. Where it is `none` and `hermitboxd` runs
as an ordinary user, the doctor names each socket that controls the host this user can open,
such as Docker's, LXD's, Incus's or libvirt's.

An ordinary user's sandboxes keep that user's supplementary groups. Only root can drop them, and
the namespaced mode's user namespace hides them without removing them: the kernel still grants
the groups' access. So on `none`, a member of `docker` or `lxd` gives every sandbox control of the
host. Take the user out of those groups, use a host where the namespaced mode starts, or run
`hermitboxd` as root: its sandboxes then run as pool users with no supplementary groups, and reach
only the sockets every local user can.

A create that must not act as the installing user requires `separate-users`. Placement refuses it
on a node whose sandboxes share that user, naming the guarantee.

### System calls and signals

The launcher of untrusted commands adds a supervisor guard before executing user code. It denies
legacy thread signals, pidfd signals, scheduler changes, cross-process rlimit access, joining the
supervisor's process group, and signals to its thread group. Legacy kill and queued process
signals allow the command's initial PID and separate process groups. They refuse other positive
PIDs, because Linux also accepts supervisor thread IDs there.

Use the agent's process signal API for individual child PIDs; guest tgkill remains available
for other thread groups. The trusted supervisor retains its process controls.

The syscall filter denies mount, unmount, pivot_root, chroot, ptrace, cross-process memory
operations and pidfd_getfd descriptor copying. It also denies keyctl/add_key/request_key, bpf,
kernel modules, unshare/setns, reboot/kexec, open_by_handle_at/name_to_handle_at,
perf_event_open, userfaultfd, io_uring_setup, swapon/swapoff, UID/GID changes and capability
changes. Clone flags creating namespaces are denied. clone3 returns ENOSYS so libc can use the
checked clone fallback. no_new_privs prevents setuid executables gaining privileges. The existing
platform seccomp policy stays active.

### Resources

Host policy fixes rlimits for virtual address space, descriptors, per-UID processes and CPU
time per process, beside the cgroup's limits where it has them. The virtual ceiling allows V8's
large virtual reservations; it is separate from the resident budget.

Nice is a best-effort process priority, not a per-sandbox CPU weight. `resources.cpuWeight` is
refused with 422 before compute starts, and so is `resources.cpuMillis` where the sandbox's cgroup
can't hold it ([Limits](#limits)). Units reserve `cpuReservationMillis` for admission.

Without a cgroup's `memory.max`, the agent samples the entire descendant tree's RSS every 100 ms.
When that sum passes the memory budget, it reads each process's proportional share (PSS), which
counts a page several processes share once, and kills the tree only if that passes the budget too.
That is not a hard memory cap: allocations can overshoot between samples.

Admission uses the enclosing container's readable memory allowance, not unrestricted host RAM. The
enclosing platform's own memory limit still applies.

Existing native specifications naming a CPU ceiling must be recreated as unit/admission-only
specifications before restarting. Explicit hard-limit requests are never silently downgraded
to reservations; persistent data is retained.

### Network

In the plain mode, network-off is a filter, not a namespace; the namespaced mode adds an empty
network of its own ([two modes](#two-modes)). Landlock TCP connect filtering is used where
available. The announced seccomp fallback also denies connect, bind, sendto, sendmsg and sendmmsg
in command launchers. The authenticated supervisor's listener remains reachable. In this mode,
commands cannot start new application listeners.

Internet-enabled processes share the enclosing network namespace. The process tier has no
container network boundary. Where the host does not grant `kernel-network-policy`, all
Internet-enabled process workloads must therefore be mutually trusted, including when they have
separate UIDs. Guest code can dial host and neighbouring application listeners.

Where the host grants it, each process sandbox runs in a cgroup of its own whose eBPF programs
decide every destination in the kernel ([bpf.md](bpf.md)). That needs `hermitboxd` as root (the
server preset's unit included), or an ordinary user with `CAP_BPF`, `CAP_NET_ADMIN`, a delegated
cgroup and a BPF filesystem directory of its own. Then:

- With public internet on, it reaches what a container reaches with the host firewall loaded.
  It never reaches this host's services (at any address it has, as its addresses change), another
  sandbox's ports, link-local or AWS's IPv6 metadata, or private addresses on the served ports.
- Hostname egress (`egress`) goes only through gateways `hermitboxd` serves for that sandbox.
- Address rules (`egressAddresses`) allow or deny exactly the prefixes and ports named.

Its own listeners stay reachable over loopback. From another machine only its published ports
are, as a container's, and a UDP socket hears only peers it sent to.

The sandbox reports `host-firewall` once its programs are attached and verified, and they survive
any daemon restart the sandbox survives. One whose programs can't be verified after a restart is
stopped. While a sandbox started before the host had them runs, the tier reports `host-firewall`
off. A host without the capability refuses `egress` and `egressAddresses` on this tier, naming
it; nothing is approximated.

The agent's spare-port proxy verifies target ownership independently. A bounded port-only
channel asks a trusted worker, created before Landlock, to find an owned listening socket and
connect. The worker then verifies the actual server-side socket's inode and full TCP tuple against
the supervisor's descendant descriptors. PID start identities are checked throughout.

No request bytes are sent before this proof; missing or inaccessible kernel metadata fails closed.
A shared UID, a matching port, or an owned listener on a different address cannot authorize
a foreign peer. This worker never executes guest code and exposes no general filesystem or
network request interface. This protects agent forwarding, not direct guest TCP connections.

### Sleep and data

Sleep retains memory. A sandbox with a cgroup of its own is frozen whole (`cgroup.freeze`, so
nothing forks past it) and thawed on wake. One without has its tree stopped with SIGSTOP and
continued with SIGCONT. Stop thaws it, sends TERM, then KILL after the configured grace. A kill
of a sandbox with a cgroup is `cgroup.kill`, asleep or not. Whatever is left in its cgroup once
its supervisor is gone is killed before the cgroup is removed. Signals use checked kernel start
identities and pidfds.

The supervisor adopts descendants. Snapshot, fork, export and restore copy data with the same
safe filesystem walk as the container tier. Private signing material and runtime journals
are excluded. A daemon restart adopts surviving supervisors; a platform container restart
requires booting them again from retained data.

### What it shares

The kernel is the host container's kernel. A kernel escape from one process is an escape
from that container. Separate UIDs improve access control. Shared UID mode also shares
per-UID resource limits and the user's groups, permits signaling other sandboxes or same-user
services, and reaches that user's Unix sockets as [Unix sockets](#unix-sockets) says.

Use shared UID mode only for mutually trusted workloads. Its supervisor guard protects its own
agent but does not create a separate user identity. The network trust requirement above also
applies to separate-UID process sandboxes. For mutually untrusted workloads choose another tier:
`vm` gives each sandbox its own kernel, `gvisor` a user-space kernel, and `container` and `wasm`
their own boundaries, with the capabilities and shared-worker limits in [tiers.md](tiers.md).

See [speed.md](speed.md) for measured cohorts and budgets.
