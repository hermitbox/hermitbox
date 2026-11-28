<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/header-dark.png">
    <img alt="hermitbox: sandboxes on Linux hosts you own" src=".github/assets/header-light.png" width="100%">
  </picture>
</p>

<p align="center">
  <b>Sandboxes for your agents, on Linux machines you own.</b>
</p>

<p align="center">
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/agents.md">Use with your agent</a> ·
  <a href="docs/tiers.md">Isolation tiers</a> ·
  <a href="LICENSE.md">Licence</a>
</p>

## Install

```sh
curl -fsSL https://hbx.sh | sh
```

It asks nothing and runs as your user, without root or Docker. When it finishes, it prints an API
URL and a key.

Try it from the CLI:

```sh
~/.local/bin/hermitbox run -- echo hello
```

### Or let your agent do it

Paste this into any agent that can run commands on your machine:

```text
Install Hermitbox on this machine and connect yourself to it.
Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo.
Then add `hermitbox mcp` to your MCP settings by its absolute path (~/.local/bin/hermitbox).
It reads the credentials the installer saved, so never copy a key into a config file or this chat.
For anything else, follow https://docs.hermitbox.dev/llms.txt.
Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it.
```

Or add it in one step:

<p>
  <a href="docs/agents.md#claude"><img alt="add to Claude" src=".github/assets/add-to-claude.png" height="28"></a>
  <a href="docs/agents.md#cursor"><img alt="add to Cursor" src=".github/assets/add-to-cursor.png" height="28"></a>
  <a href="docs/agents.md#vs-code"><img alt="add to VS Code" src=".github/assets/add-to-vscode.png" height="28"></a>
  <a href="docs/agents.md#codex"><img alt="add to Codex" src=".github/assets/add-to-codex.png" height="28"></a>
  <a href="docs/agents.md#chatgpt"><img alt="add to ChatGPT" src=".github/assets/add-to-chatgpt.png" height="28"></a>
</p>

## Quickstart

Add the TypeScript SDK, `hermitbox-<version>.tgz`, from the
[latest release](https://github.com/hermitbox/hermitbox/releases/latest). Then set the URL and key
the installer printed as `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox({
  url: process.env.HERMITBOX_API_URL!,
  key: process.env.HERMITBOX_API_KEY!,
})

const box = await hb.sandbox()

const result = await box.run('echo hello')
console.log(result.stdout) // hello

await box.delete()
```

[TypeScript SDK](sdk/typescript/README.md) · [Python SDK](sdk/python/README.md)

## One thing at a time

### <img src=".github/assets/crab-terminal.png" width="48" alt=""> Run commands

A string runs through `sh -c`. An array runs the program directly.

```ts
const result = await box.run(['ls', '-la', '/data'])
console.log(result.code, result.stdout)
```

### <img src=".github/assets/crab-files.png" width="48" alt=""> Keep files

Files under `/data` stay with the box, across sleeps and restarts.

```ts
await box.write('notes.txt', 'remember this')
const notes = await box.read('notes.txt')
```

### <img src=".github/assets/crab-preview.png" width="48" alt=""> Open a port

Publish a port and get a URL for it.

```ts
const url = await box.expose(3000)
```

### <img src=".github/assets/crab-snapshot.png" width="48" alt=""> Snapshot and fork

Save the box as it is, then start copies from that point.

```ts
const snapshot = await box.snapshot()
const copy = await snapshot.fork()
```

### <img src=".github/assets/crab-desktop.png" width="48" alt=""> Browsers, desktops, Git and more

A browser with CDP, X11 desktops over noVNC, Git, shells, webhooks and events:
[native tools](docs/native-tools.md), [the SDK reference](sdk/typescript/README.md).

## One crab, one box

Every sandbox is a hermit crab in a cardboard box. What the crab is doing is the sandbox's state.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/states-dark.png">
    <img alt="Sandbox states: running, starting, sleeping, resting, stopped, failed" src=".github/assets/states-light.png" width="100%">
  </picture>
</p>

A sleeping box keeps its data, and wakes on the next call or connection:

```ts
await box.sleep()
await box.wake()
```

## Choose the walls

| Tier | Runs | Needs |
| --- | --- | --- |
| `process` | Native commands as your user | Nothing extra |
| `wasm` | agentOS registry packages | Nothing extra |
| `container` | Images | Docker or Podman |
| `gvisor` | Images, under gVisor | Docker with gVisor's `runsc` |
| `vm` | amd64 images with their own kernel | x86_64 with KVM |

Ask for a tier and you get it, or a refusal that says what the host is missing.
[Tier comparison](docs/tiers.md), [VM requirements](docs/vm.md).

A container box needs Docker or Podman, or a server install:

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox({
  url: process.env.HERMITBOX_API_URL!,
  key: process.env.HERMITBOX_API_KEY!,
})

const box = await hb.sandbox({ isolation: 'container', image: 'alpine:3.22' })

const result = await box.run(['cat', '/etc/alpine-release'])
console.log(result.stdout.trimEnd()) // 3.22.x

await box.delete()
```

## On a server

Point a domain's DNS A record at the server and allow TCP 443. The installer gets a TLS certificate
for the API and renews it.

```sh
curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=sandboxes.example.com sh
```

[Installation](docs/install.md) covers presets and fleets. [Operations](docs/operations.md) covers
TLS, upgrades and recovery.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.png">
    <img alt="" src=".github/assets/divider-light.png" width="100%">
  </picture>
</p>

[Documentation](docs/README.md) · [Architecture](docs/architecture.md) ·
[HTTP API](control/openapi/hermitbox.openapi.json) · [Contributing](CONTRIBUTING.md)

Hermitbox is open source under [AGPL-3.0-only](LICENSE.md). The SDKs, integrations, Action and
stack templates are [Apache-2.0](LICENSES/Apache-2.0.txt).
[Protocol format history](docs/protocol.md#format-names).

Earlier releases, published as pryx and blocklyd, keep the licences they shipped under.
