<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src=".github/assets/header-light.png" width="100%">
  </picture>
</p>

<p align="center">
  <b>Sandboxes for your agents, on Linux machines you own.</b>
</p>

<p align="center">
  <a href="https://hermitbox.dev/">Website</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a> ·
  <a href="https://docs.hermitbox.dev/agents/">Use with your agent</a> ·
  <a href="https://docs.hermitbox.dev/tiers/">Isolation tiers</a> ·
  <a href="LICENSE.md">Licence</a>
</p>

## Install

On Linux (x86_64 or aarch64), as your own user. No root, no Docker.

```sh
curl -fsSL https://hbx.sh | sh
```

It installs Hermitbox, starts it, and prints its API URL and key. Try it:

```sh
~/.local/bin/hermitbox run -- echo hello
```

### Connect your agent

Paste this into any agent that can run commands on your machine:

```text
Install Hermitbox on this machine and connect yourself to it.
Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo.
Then add `hermitbox mcp` to your MCP settings by its absolute path (~/.local/bin/hermitbox).
It reads the credentials the installer saved, so never copy a key into a config file or this chat.
For anything else, follow https://docs.hermitbox.dev/llms.txt.
Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it.
```

Or add it to your agent:

<p>
  <a href="https://docs.hermitbox.dev/agents/#claude"><img alt="Add to Claude" src=".github/assets/add-to-claude.png" height="28"></a>
  <a href="https://docs.hermitbox.dev/agents/#cursor"><img alt="Add to Cursor" src=".github/assets/add-to-cursor.png" height="28"></a>
  <a href="https://docs.hermitbox.dev/agents/#vs-code"><img alt="Add to VS Code" src=".github/assets/add-to-vscode.png" height="28"></a>
  <a href="https://docs.hermitbox.dev/agents/#codex"><img alt="Add to Codex" src=".github/assets/add-to-codex.png" height="28"></a>
</p>

## Quickstart

Install the TypeScript SDK from the release:

```sh
npm install https://github.com/hermitbox/hermitbox/releases/download/v0.2.0/hermitbox-0.2.0.tgz
```

Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` to the values the installer printed. Then:

```ts
import { Hermitbox } from 'hermitbox'

// Connect with the URL and key the installer printed.
const hb = new Hermitbox({
  url: process.env.HERMITBOX_API_URL!,
  key: process.env.HERMITBOX_API_KEY!,
})

// Create a sandbox on the host's default tier.
const box = await hb.sandbox()

// Run a command in it.
const result = await box.run('echo hello')
console.log(result.stdout) // hello

// Delete it when you're done.
await box.delete()
```

<details>
<summary>Python</summary>

```sh
pip install https://github.com/hermitbox/hermitbox/releases/download/v0.2.0/hermitbox-0.2.0-py3-none-any.whl
```

```python
import os

from hermitbox import Hermitbox

# Connect with the URL and key the installer printed.
hb = Hermitbox(
    url=os.environ['HERMITBOX_API_URL'],
    key=os.environ['HERMITBOX_API_KEY'],
)

# Create a sandbox on the host's default tier.
box = hb.sandbox()

# Run a command in it.
result = box.run('echo hello')
print(result.stdout)  # hello

# Delete it when you're done.
box.delete()
```

</details>

[TypeScript SDK](sdk/typescript/README.md) · [Python SDK](sdk/python/README.md)

## What a box can do

### <img src=".github/assets/crab-terminal.png" width="48" alt=""> Run commands

```ts
// A string runs through sh -c.
await box.run('ls -la /data')

// An array runs the program directly.
const result = await box.run(['ls', '-la', '/data'])
console.log(result.code) // 0
```

### <img src=".github/assets/crab-files.png" width="48" alt=""> Keep files

```ts
// Files under /data stay with the box.
await box.write('notes.txt', 'remember this')

const notes = await box.read('notes.txt')
console.log(notes) // remember this
```

### <img src=".github/assets/crab-preview.png" width="48" alt=""> Open a port

```ts
// Publish port 3000 and get a URL for it.
const url = await box.expose(3000)
```

### <img src=".github/assets/crab-snapshot.png" width="48" alt=""> Snapshot and fork

```ts
// Save the box as it is.
const snapshot = await box.snapshot()

// Start a copy from that point.
const copy = await snapshot.fork()
```

### <img src=".github/assets/crab-desktop.png" width="48" alt=""> Browsers, desktops, Git and more

A browser with CDP, X11 desktops over noVNC, Git, shells, webhooks and events:
[native tools](docs/guides/browser-and-desktop.md) and [the SDK reference](sdk/typescript/README.md).

## Lifecycle

Every sandbox moves through six states.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/states-dark.png">
    <img alt="Sandbox states: running, starting, sleeping, resting, stopped, failed" src=".github/assets/states-light.png" width="100%">
  </picture>
</p>

```ts
// Sleep: compute stops, the data stays.
await box.sleep()

// Wake it yourself, or let the next command or connection wake it.
await box.wake()
```

## Isolation tiers

| Tier | Runs | Needs |
| --- | --- | --- |
| `process` | Native commands as your user | Nothing extra |
| `wasm` | agentOS registry packages | Nothing extra |
| `container` | Images | Docker or Podman |
| `gvisor` | Images, under gVisor | Docker with gVisor's `runsc` |
| `vm` | amd64 images with their own kernel | x86_64 with KVM |

Ask for a tier and you get it, or a refusal that says what the host is missing.
[Tier comparison](docs/reference/tiers.md), [VM requirements](docs/guides/virtual-machines.md).

A container needs Docker or Podman on the host, or a server install:

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox({
  url: process.env.HERMITBOX_API_URL!,
  key: process.env.HERMITBOX_API_KEY!,
})

// Ask for a container from an image.
const box = await hb.sandbox({
  isolation: 'container',
  image: 'alpine:3.22',
})

// Run a command directly without a shell.
const result = await box.run(['cat', '/etc/alpine-release'])
console.log(result.stdout.trimEnd()) // 3.22.x

// Delete it when you're done.
await box.delete()
```

## On a server

On a Linux server with root, point a domain's DNS A record at it and allow TCP 443. The installer
gets a TLS certificate for the API and renews it.

```sh
curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=sandboxes.example.com sh
```

[Installation](docs/get-started/install.md) covers presets and fleets. [Operations](docs/guides/operate.md) covers
TLS, upgrades and recovery.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.png">
    <img alt="" src=".github/assets/divider-light.png" width="100%">
  </picture>
</p>

[Documentation](https://docs.hermitbox.dev/) · [Architecture](docs/reference/architecture.md) ·
[HTTP API](control/openapi/hermitbox.openapi.json) · [Contributing](CONTRIBUTING.md)

Hermitbox is open source under [AGPL-3.0-only](LICENSE.md). The SDKs, integrations, Action and
stack templates are [Apache-2.0](LICENSES/Apache-2.0.txt).
[Protocol format history](docs/reference/protocol.md#format-names).

Earlier releases, published as pryx and blocklyd, keep the licences they shipped under.
