# Capabilities

What a Hermitbox sandbox can do, one capability per row, each linked to the code or the page that
implements it. Use it to check whether a feature exists before you build on it. Measurements are
in [speed](speed.md), and [tiers](tiers.md) states each tier's limits. The browser, desktop, SSH
and mount tools need the prepared images and host policy in
[native tools](../guides/browser-and-desktop.md).

Hermitbox is **open source under AGPL-3.0-only**. The parts you embed or copy into your own project
(the SDKs, the integrations, the GitHub Action and the stack templates) are Apache-2.0.

| Capability | Hermitbox |
| --- | --- |
| Create from image | [yes, container and vm tiers](../../control/src/public-model.ts) |
| Create from snapshot | [yes](../../control/src/public-model.ts) |
| Create from warm template | [yes](../guides/templates-from-code.md) |
| Templates from code | [yes, builder](../../sdk/typescript/src/template.ts) |
| Run command | [yes, run](../../sdk/typescript/src/handles.ts) |
| Stream output | [yes, stream](../../sdk/typescript/src/handles.ts) |
| Background process | [yes, spawn](../../sdk/typescript/src/handles.ts) |
| Process stdin | [yes, stdin](../../sdk/typescript/src/handles.ts) |
| Signals | [yes, signals](../../sdk/typescript/src/handles.ts) |
| PTY | [yes, PTY](../../sdk/typescript/src/handles.ts) |
| Persistent shell sessions | [yes, shell](../../sdk/typescript/src/handles.ts) |
| waitForPort | [yes, process readiness](../../agent/src/field_process.rs) |
| Read files | [yes](../../sdk/typescript/src/files.ts) |
| Write files | [yes](../../sdk/typescript/src/files.ts) |
| List files | [yes](../../sdk/typescript/src/files.ts) |
| Watch files | [yes](../../sdk/typescript/src/files.ts) |
| Upload files | [yes](../../sdk/typescript/src/files.ts) |
| Download files | [yes](../../sdk/typescript/src/files.ts) |
| Find files | [yes, bounded native search](../../agent/src/file_search.rs) |
| Grep file contents | [yes, bounded native search](../../agent/src/file_search.rs) |
| Directory sync | [yes, incremental](../../sdk/typescript/src/local-files.ts) |
| Git | [yes, native command wrapper](../../sdk/typescript/src/git.ts) |
| Ports and preview URLs | [yes, token-protected agent previews](sandbox-agent.md) |
| Raw tunnels | [yes, edge TCP/TLS fronts](../../edge/src/front.ts) |
| Egress allowlist including DNS | [yes, container host policy](../../src/runtime/docker/egress.rs); [process sandboxes in the kernel where the host grants it](bpf.md) |
| Internet off | [yes, tier-specific enforcement](tiers.md) |
| Sleep with memory | [yes, suspension by tier](tiers.md) |
| Sleep (disk kept) | [yes](tiers.md) |
| Auto-resume on request | [yes, edge hold and wake](../../control/src/edge-service.ts) |
| Snapshot | [yes](../../control/src/sandboxes.ts) |
| Fork | [yes, snapshot forks](../../control/src/sandboxes.ts) |
| Move between owned hosts | [yes, fenced transfer](../../control/src/transfers.ts) |
| TTL | [yes](../../control/src/sandbox-lifetime.ts) |
| Idle timeout | [yes](../../control/src/sandbox-lifetime.ts) |
| Keep alive | [yes](../../control/src/sandbox-lifetime.ts) |
| Labels | [yes](../../control/src/sandboxes.ts) |
| Metadata | [yes](../../control/src/sandboxes.ts) |
| Lookup by name or metadata | [yes](../../control/src/sandboxes.ts) |
| Metrics | [yes, bounded retained samples](../../control/src/sandbox-lifetime.ts) |
| Lifecycle events | [yes](../../control/src/events.ts) |
| Webhooks | [yes, signed and retried](../../control/src/webhooks.ts) |
| Code interpreter with charts | [yes on containers and processes](../guides/code-interpreter.md) |
| Desktop and computer use | [containers and namespace-capable processes, X11/noVNC](../guides/browser-and-desktop.md) |
| SSH | [containers and namespace-capable processes, raw or HTTP edge wake](../guides/browser-and-desktop.md) |
| Object-store bucket mounts | [yes, real FUSE with host opt-in](../guides/browser-and-desktop.md) |
| Browser and CDP | [yes on containers and processes](../guides/browser-and-desktop.md) |
| Per-sandbox MCP server | [yes](mcp.md) |
| GitHub Action | [yes, repo action](../../action/action.yml) |
| CLI | [yes](../../cli/src/main.ts) |
| TypeScript SDK | [yes](../../sdk/typescript/src/index.ts) |
| Python SDK | [yes, sync and async](../../sdk/python/src/hermitbox/__init__.py) |
| Rust SDK | [yes, Tokio async](../../sdk/rust/src/lib.rs) |
| Self-hosted deployment | [yes, owned Linux hosts](../guides/operate.md) |
| Runs without root | Process and Wasm tiers; containers on a rootless engine that maps the data owner, such as Podman with keep-id ([rootless engines](tiers.md#rootless-engine-measurements)); [vm where the user can open `/dev/kvm`](../guides/virtual-machines.md#what-a-host-needs) |
| Projects and quotas | [yes](api.md#projects-and-limits) |
| Machine providers and autoscale | [yes, owned-node adapters](../guides/add-machines.md) |
| Source availability and licence | [AGPL-3.0-only](../../LICENSE.md); SDKs, integrations, GitHub Action and stack templates [Apache-2.0](../../LICENSES/Apache-2.0.txt) |

## Guarantees by tier

Every sandbox reports the [guarantees](host-capabilities.md) its tier gives on its host, and a
create can `require` any of them. A guarantee the node doesn't announce reads false. Where each
one can be true:

- `own-kernel`: vm only.
- `memory-limit`: container when the engine enforces it, and vm (the guest's RAM).
- `cpu-limit`: container when the engine enforces it, and vm (whole vCPUs).
- `private-network`: container and vm.
- `private-pids`: container and vm.
- `separate-users`: process as root, when the credential-drop probe passes.
- `host-firewall`: container, on a rootful engine with the host firewall loaded, and process
  where `kernel-network-policy` is on and the sandbox's own programs are attached ([bpf.md](bpf.md)).
- `memory-sleep`: process, container on a rootful engine with memory limits, and an ordinary
  user's vm once its start test has restored a guest on that host.
- `browser-sandbox`: container with the native-tools seccomp profile and user namespaces, and
  process when its browser probe passes.

The vm tier runs only where KVM works: as an ordinary user, or as root through its separate
worker service, which the server preset installs. [Virtual machines](../guides/virtual-machines.md)
covers its guarantees, network policy, limits and what is tested;
[tiers.md](tiers.md#vm-tier-measurements) has its thirty-sample measurements.

## How this is tested

CI's unit, Docker or end-to-end suites exercise every implementation in the table. The process
tier's desktop and HTTP SSH are tested as an ordinary user on the signed installation, through
both SDKs and the installed CLI. [Startup measurements](speed.md) give thirty samples per tool, and
show how the resource guarantees of containers and processes differ.
