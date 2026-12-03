---
agent: >-
  Set up Hermitbox's native tools on this host. Run `hermitbox doctor` and tell me which tiers and
  tools are on, and why any are off. On the container tier, create the prepared templates with
  `hermitbox template create desktop`, `hermitbox template create browser` and `hermitbox template
  create tools`. Host changes such as the seccomp profile need root: show me those commands and
  run them only after I confirm. Then use the page's TypeScript calls for the browser, desktop or
  SSH I ask for.
---

# Native tools

Run headless browsers, X11 desktops, SSH sessions, and S3 bucket mounts inside container and process
sandboxes. Each tool wraps a maintained open-source program, with scoped routes owned by the agent and
access owned by the edge.

## A browser and a kernel

```ts
// A process sandbox on a host that can run the sandboxed browser.
const box = await hb.sandbox({
  isolation: 'process',
  require: ['browser-sandbox'],
})

// Take a screenshot, or drive the browser over CDP.
const page = await box.browser.screenshot('https://example.com')
const { url: cdp } = await box.browser()

// Run Python in the same box.
const python = await box.python()
const answer = await python.run('6 * 7')
console.log(answer.text) // 42
```

The **container** tier provides desktops, browsers, SSH and bucket mounts as the sandbox user.
The **process** tier provides browsers, Python and Node kernels, desktops and SSH through a
separately verified tool bundle when the host meets each tool's prerequisites; mounts keep their
capability refusal. Wasm refuses native tools.

Measurements are in [speed](../reference/speed.md). `toolsVersion` is separate from the stable agent API version.

## Process tools

A release carrying `process-tools.json` beside its installed agent supplies a digest-pinned
runtime and a separate corresponding-source release asset. Neither enters the base installation.

Without kernel network policy, the first browser or kernel request fetches the runtime over
verified HTTPS, checks its archive and complete file inventory, and publishes a read-only
per-user cache outside sandbox data. With kernel network policy, the node acquires that pinned
runtime into its protected host cache before launching the supervisor, so a workload's egress
rules cannot block trusted runtime setup.

Consumers still verify the complete immutable cache;
their downloads and scratch stay private to their UID and retain their existing retirement.
Older agents that cannot verify a sealed host-owned cache report native tools unavailable on
policed hosts until upgraded. Their ordinary per-user cache behavior remains supported.

Placement and capability probes never fetch tools. Source-only builds without
the descriptor name the missing artifact and keep these tools off.

### Host requirements

The upstream builds are python-build-standalone CPython 3.12.16 (20261110), Node's official
24.22.1 tarball and Chrome Headless Shell 158.0.8127.18. Small launchers select the bundle's
libraries and use **host glibc**, without rewriting binaries or shipping a private glibc.
The complete dependency set requires x86_64 Linux with glibc **2.34** or later; the probe
reports the actual host version and names the minimum on an older host. Pinned inputs,
complete notices and corresponding-source directions are described in the
[bundle documentation](../../templates/process-tools/README.md).

Private IPC requires enforced Landlock ABI 6 abstract-socket scopes and fresh signed proof
from every live managed supervisor. Legacy or unverified peers keep tools off with a reason;
unknown process history on the current boot requires a host restart. Ordinary process
commands remain available. Process tools currently refuse `network: none` rather than
loosening its socket restrictions.

The process browser additionally requires usable unprivileged user namespaces under the
host's security policy. It always keeps Chromium's sandbox, with bubblewrap providing private
mount, PID, IPC and temporary-file namespaces. Its debugging pipe and scoped Unix proxy expose
the same expiring browser capability through the edge; no browser TCP listener is added.
`require: ['browser-sandbox']` requires both host readiness and the copy's observed launch
policy. An operator can enable namespaces in the host policy; the user installer changes no
sysctl, LSM profile or container policy.

### Process desktops and SSH

The full desktop/OpenSSH component requires x86_64 Linux with host glibc **2.36** or later,
usable unprivileged user namespaces and the private IPC/history checks above. The core browser
and kernels keep their **2.34** minimum. `hermitbox doctor` reports `process-desktop` and `process-ssh`
with the observed requirement when either is off. The installer does not change host policy.

Xvfb and headful Chromium run with software rendering in a private PID, IPC and temporary-file
view; Chromium keeps its own sandbox. Each sandbox has its own display. VNC, websockify and
the desktop command adapter use scoped Unix sockets; no shared host display or VNC TCP port
is exposed. The same desktop methods and expiring noVNC URL work through the HTTP edge.
No window manager runs by default.

```ts
// A process sandbox whose host can prove the desktop and SSH tools.
const box = await hb.sandbox({
  isolation: 'process',
  units: 4,
  requiredTools: ['desktop', 'ssh'],
})

// Take a screenshot, then click, type and press a key.
const png = await box.desktop.screenshot()
await box.desktop.click(100, 100)
await box.desktop.type('hello')
await box.desktop.key('Return')

// Open SSH with hermitbox sandbox ssh <sandbox-id>, or access.connect() with an SSH client.
const access = await box.ssh()

// Revoke the SSH lease when you're done.
await box.ssh.revoke()
```

Optional `requiredTools` requires the verified native desktop/SSH capability during placement
and again before wake. A node or tier that cannot prove it is refused by name. Omitting it
keeps native service startup on demand; policed process hosts prepare the runtime archive
before supervisor launch as described above. Existing container templates and calls keep their
behavior; they do not claim the native process bundle's capability. `network: none` refuses
these native tools while preserving its egress restrictions.

Native OpenSSH serves accepted Unix connections as the sandbox's own user, with its normal
authentication, host keys and command/PTY behavior. The HTTP-only user preset carries those
bytes over the authenticated agent WebSocket using OpenSSH ProxyCommand. Private client keys
stay in memory, and authorization stays outside persistent sandbox data. Lease capacity,
expiry, revocation, wake and neighbour isolation apply to this transport too. Startup measurements
comparing the process and container tools are in [speed](../reference/speed.md).

## Container tools

```sh
hermitbox template create desktop
hermitbox template create browser
hermitbox template create tools
```

Use a released version of the three prepared images, or `--image` for your built image.
The native-tools image contains OpenSSH, Mountpoint S3 and rclone, and the desktop dependencies;
the desktop image selects its X11 start command.

The browser image uses the official Playwright
image as a donor, retaining only its open-source headless shell and FFmpeg, and publishes a
sanitized flattened filesystem. No published layer contains the donor's proprietary Widevine
module.

Templates retain complete upstream notices and source URLs; the licence inventories
are [native tools](../licences/native-tools-debian.json), [browser](../licences/browser.json),
[Playwright](../licences/playwright.json), [desktop Python](../licences/desktop-python.json) and
[rclone](../licences/rclone-modules.json).

The container browser also runs under the default container policy. Its inner Chromium sandbox
requires user namespaces and the approved native-tool policy; `hermitbox doctor` reports whether the caller can use them. The public
`browser-sandbox` guarantee additionally requires the node's native-tool policy. A missing
guarantee can be required at creation and causes placement refusal. See
[host capabilities](../reference/host-capabilities.md) for the distinction between false and unknown.
FUSE additionally requires the real `/dev/fuse` character device. Install the
[host profile](../../deploy/native-tools-seccomp.json) as a protected root-owned file:

```sh
sudo install \
  -m 600 \
  deploy/native-tools-seccomp.json \
  /etc/hermitbox/native-tools-seccomp.json
```

```toml
[docker]
native_tools_seccomp = "/etc/hermitbox/native-tools-seccomp.json"
native_fuse = true
# On AppArmor hosts, load the provided profile in enforcing mode first.
native_tools_apparmor = "hermitbox-native-tools"
```

On an AppArmor host, also load `deploy/hermitbox-native-tools.apparmor` with
`sudo apparmor_parser -r deploy/hermitbox-native-tools.apparmor`. It is derived from Docker's Moby
profile and retains its other denials. The node requires the selected name to already be in
enforcing mode; `unconfined` and complain-mode profiles are refused. On hosts without AppArmor,
omit `native_tools_apparmor`. The default policy is unchanged.

The host seccomp profile wraps Playwright 1.65.0's Apache-2.0 seccomp profile and explicitly permits
mount/unmount and chroot syscalls. Chromium chroots inside its own user namespace; the kernel
still requires that namespace's CAP_SYS_CHROOT, which ordinary commands do not have.

FUSE uses a nested user/mount namespace; the sandbox never receives
SYS_ADMIN in the host or original Docker namespace. Only a mount worker retains that capability
inside its own namespace, sharing only the approved target. Ordinary commands/PTYs drop it.

A bounded 16-MiB private `/mnt` tmpfs holds mountpoint metadata while the image root stays read-only.
Native FUSE requires a non-root sandbox user; the prepared native templates use UID 1000.
Namespace setup runs only for native templates or creates with mounts. Ordinary images,
including root images, keep their normal bootstrap on a host that approves FUSE.

Default hosts keep
all capabilities dropped, read-only root, no-new-privileges and their existing seccomp policy.
A request cannot select a host profile or a device. Hosts without this opt-in do not advertise
`native-fuse-mounts`, so placement refuses mounted requests before starting compute.

The host must permit nested user namespaces under its own LSM/AppArmor policy; this setting
does not turn off an LSM. A host that refuses that operation must be configured by its operator.
The node binds the container browser's inner-sandbox choice to its observed host policy through
the actual agent executable's announced bootstrap support. With no approved profile, the browser
uses the container's existing outer isolation and reports `browser-sandbox` off. A request that
requires that guarantee is refused. Legacy agents remain strict. The process browser always
requires Chromium's sandbox and refuses a host that cannot provide it.

### Desktop

```ts
// A sandbox from the desktop template.
const box = await hb.sandbox({ template: 'desktop', units: 2 })

// Get the noVNC URL and a screenshot.
const { url } = await box.desktop()
const png = await box.desktop.screenshot()

// Click, type, press a key, move the pointer and scroll.
await box.desktop.click(100, 100)
await box.desktop.type('hello')
await box.desktop.key('Return')
await box.desktop.move(120, 100)
await box.desktop.scroll(0, 1)
```

The display defaults to 1280×720; set `HERMITBOX_DESKTOP_WIDTH`/`HERMITBOX_DESKTOP_HEIGHT` between 64 and
8192 in the template environment. The ready-to-run desktop uses TigerVNC and JWM. The standalone
Hermitbox desktop image uses Xvfb and x11vnc.

Both disable the X11 TCP listener, restrict VNC to loopback and bind websockify to loopback on 6080.
`desktop()` exposes noVNC with a fresh random capability in the URL
fragment, valid for at most five minutes and no longer than the agent token.

Minting another URL rotates access. The WebSocket must present that token; websockify's TokenFile adapter also
checks wall-clock expiry. Requests are not logged with tokens. An authenticated MCP caller can
use `screenshot`, `click`, `type` and `key`; screenshots are native PNG image content.

### Browser

```ts
// A sandbox from the browser template.
const box = await hb.sandbox({ template: 'browser', units: 4 })

// Connect with Playwright using chromium.connectOverCDP(cdp).
const { url: cdp } = await box.browser()

// Or take a screenshot directly.
const page = await box.browser.screenshot('https://example.com')
```

In containers, CDP remains on loopback 9222. The exposed 9223 HTTP/WebSocket proxy requires a random expiring
capability, delegates forwarding to http-proxy, and rewrites discovery for the edge URL prefix.
Keep the returned URL private. New connections fail after expiry/rotation. Existing browser/VNC
WebSockets can live until disconnection, as other authenticated streaming sessions do.
Screenshots require HTTP(S) URLs without embedded credentials and return bounded PNG bytes.
The browser's network access is the sandbox's own network policy.

### SSH

```ts
// A sandbox from the tools template.
const box = await hb.sandbox({ template: 'tools', idle: '10m' })

// Pin hostKey and pass key to an SSH client in memory.
const { host, port, user, key, hostKey } = await box.ssh()

// Revoke the SSH lease when you're done.
await box.ssh.revoke()
```

`hermitbox sandbox ssh <sandbox-id>` wraps OpenSSH, loads the one-time private key into a dedicated
local ssh-agent over stdin, pins the returned host key, and revokes on exit. It never writes the
client private key. Each call creates an independent ECDSA P-384 key and listener requiring hybrid
post-quantum key exchange (`mlkem768x25519-sha256` or `sntrup761x25519-sha512@openssh.com`).

Raw SSH is
routed through the edge's hold/wake front with a session-bound preface. Raw slots are absent
from HTTP previews and disk-restored assignments. Revocation retires routes and closes sessions.

Keys expire at the earlier of the scoped capability, five minutes and **idle from issue**;
this conservative bound ensures a sandbox that sleeps past idle cannot revive access.
OpenSSH checks wall-clock public-key expiry even immediately after wake. A stop/new agent
invalidates old raw slots; request a new lease. Only public lease metadata reaches control.
Ordinary serialization of SDK SSH handles omits `key`.

New leases can also advertise `webSocketUrl` and `transport`. The CLI uses OpenSSH's
ProxyCommand through the authenticated HTTP edge when its live advertisements report an
HTTP-only deployment; an available raw front remains the default. Both paths use the same
lease, host key, expiry, revocation and epoch checks. TypeScript `access.connect()` and
Python `access.connect()` open the authenticated binary WebSocket for an SSH client; await
the Python call in async mode. The connection carries OpenSSH bytes without interpreting
them. Registration requires a live edge advertising a transport the agent can serve.

### Bucket mounts

```ts
// Mount a bucket prefix at /mnt/data.
const box = await hb.sandbox({
  image: 'ghcr.io/hermitbox/hermitbox-tools:<release-version>',
  mounts: [
    {
      bucket: 's3://my-bucket/prefix',
      path: '/mnt/data',
      readOnly: false,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY!,
        secretAccessKey: process.env.S3_SECRET_KEY!,
        region: 'us-east-1',
        endpoint: 'https://storage.example.com',
      },
    },
  ],
})

// Lists source, path, backend and state, never the credentials.
console.log(await box.mounts())
```

A mounts-only create uses the prepared tools image when no source is supplied; production
operators should pin the released image explicitly. Mountpoint S3 is preferred; an image with
rclone but without Mountpoint uses rclone mount. Both require working FUSE and obey the same host
policy. Their normal filesystem semantics apply: Mountpoint does not promise full POSIX behavior;
rclone buffers writes in a bounded private temporary cache.

The agent refuses unsupported tiers
and unavailable workers instead of emulating a mount. Paths must be below `/mnt` or persistent
data and pass the descriptor-relative no-follow walk. Roots and agent state cannot be covered.

Control seals credentials with Node's AES-256-GCM and the operator seal key, binding ciphertext
to sandbox/project. Specs, logs, listings, operation responses and data archives contain no mount
credentials. The agent receives them over its scoped transport and passes them only in mount
worker environment, with ambient AWS config/metadata providers disabled. It serves health while
holding the entrypoint until all initial mounts are ready.

A failed create is deleted; a dead worker is reported and requires an explicit restart, never an
implicit remount. The running-state hook initializes mounts on start/wake, and mounted-only
maintenance handles autonomous agent restarts. Ready agents receive no repeated credential delivery.

Mounted snapshots require explicit credentials to fork. Deletion erases sealed credentials.
Preserve the operator seal key across control restarts.

Mount workers run as the sandbox's own uid, so the image installs `mount-s3`, `rclone` and
`fusermount3` execute-only (mode 0111). The kernel then leaves a worker non-dumpable after exec,
and sandbox commands, which hold no capability, cannot read its `/proc` environment or memory or
trace it; the credentials never appear in its command line.

The agent execs each worker from a
sealed, execute-only copy of itself in memory, so the worker is not dumpable from its first
instruction either, while `/.hermitbox-agent` stays readable.

A worker refuses to start a readable
helper, so a custom image that installs one readable fails its mount instead of exposing the
credentials. This does not hold against a same-uid process with `CAP_SYS_PTRACE`, which no sandbox
command is given.

Python exposes the same callable handles in sync and async clients: `box.desktop()`,
`box.desktop.screenshot()`, `box.browser()`, `box.browser.screenshot(url)`, `box.ssh()`,
`box.ssh.revoke()` and `box.mounts()`; await them in an async context. Credentials use the public
camelCase mount fields inside the `mounts` list. See [speed](../reference/speed.md) for measured readiness.

## How this is tested

CI's ordinary-user acceptance exercises real application input, screenshots and noVNC through the
edge, plus SSH commands, HTTP wake, the installed CLI and both Python SDK modes.
